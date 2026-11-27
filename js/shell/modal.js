// Shared PCL modal.
//
// PCL reports everything the user must acknowledge in a modal, so the viewer's
// shell (js/shell/base.js) and the standalone homepage page (js/home.js) have to
// produce the same one. Both now go through this controller instead of each
// growing its own copy of the markup, the focus trap and the background lock.
//
// The markup stays a plain container with role="dialog" inside the scaled PCL
// surface rather than a native <dialog> element: .pcl-window is scaled with
// --pcl-scale, and a top-layer dialog would escape that transform and break the
// "same pixels as the launcher" contract. Because it is a custom overlay it has
// to carry the pieces <dialog> would otherwise give us for free: inert on the
// outside content, a Tab trap, Escape, and focus moved in and returned to the
// element that opened it.

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const LEAVE_MS = 170;

let instanceSeq = 0;

export class PclModal {
  constructor({ layer = null, host = null, layerClass = "", detachOnClose = false, idPrefix = "pclModal" } = {}) {
    this.layer = layer;
    this.host = host;
    this.layerClass = layerClass;
    this.detachOnClose = detachOnClose;
    this.idPrefix = idPrefix;
    this.chain = Promise.resolve();
    this.inertSiblings = new Map();
    this.title = null;
    this.caption = null;
    this.buttons = null;
    this.modal = null;
    this.ids = null;
    if (this.layer) this.adoptLayer();
  }

  // An existing layer (index.html ships one) only needs its parts looked up; a
  // page without static markup builds the same structure into its host.
  adoptLayer() {
    this.modal = this.layer.querySelector(".pcl-modal");
    this.title = this.layer.querySelector(".pcl-modal__title");
    this.caption = this.layer.querySelector(".pcl-modal__caption");
    this.buttons = this.layer.querySelector(".pcl-modal__buttons");
    this.ids = {
      title: this.title?.id || "pclModalTitle",
      caption: this.caption?.id || "pclModalCaption"
    };
  }

  buildLayer() {
    const seq = (instanceSeq += 1);
    const titleId = `${this.idPrefix}Title-${seq}`;
    const captionId = `${this.idPrefix}Caption-${seq}`;

    const layer = document.createElement("div");
    layer.className = ["pcl-modal-layer", this.layerClass].filter(Boolean).join(" ");

    const modal = document.createElement("div");
    modal.className = "pcl-modal";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", titleId);
    modal.setAttribute("aria-describedby", captionId);

    const inner = document.createElement("div");
    inner.className = "pcl-modal__inner";

    const title = document.createElement("h2");
    title.className = "pcl-modal__title";
    title.id = titleId;

    const rule = document.createElement("div");
    rule.className = "pcl-modal__rule";
    rule.setAttribute("aria-hidden", "true");

    const caption = document.createElement("div");
    caption.className = "pcl-modal__caption";
    caption.id = captionId;

    const buttons = document.createElement("div");
    buttons.className = "pcl-modal__buttons";

    inner.append(title, rule, caption, buttons);
    modal.append(inner);
    layer.append(modal);

    this.layer = layer;
    this.modal = modal;
    this.title = title;
    this.caption = caption;
    this.buttons = buttons;
    this.ids = { title: titleId, caption: captionId };
    return layer;
  }

  // Everything outside the dialog is inert while it is open, so pointer, focus
  // and assistive-technology navigation all stay inside it. The previous values
  // are remembered per element and restored verbatim on close.
  setBackgroundInert(active) {
    if (!this.layer) return;
    if (active) {
      if (this.inertSiblings.size) return;
      let node = this.layer;
      while (node && node !== document.body && node.parentElement) {
        const parent = node.parentElement;
        for (const sibling of parent.children) {
          if (sibling === node || sibling.contains(this.layer)) continue;
          this.inertSiblings.set(sibling, sibling.inert);
          sibling.inert = true;
        }
        node = parent;
      }
      return;
    }

    for (const [element, previous] of this.inertSiblings) {
      element.inert = previous;
    }
    this.inertSiblings.clear();
  }

  // Modals queue: PCL never shows two at once, and a queued one must wait for
  // the answer to the one in front of it.
  open(options) {
    const run = () => this.present(options);
    this.chain = this.chain.then(run, run);
    return this.chain;
  }

  // activeIndex 是默认聚焦/高亮的按钮。确认类弹窗把安全动作排在末位（Escape
  // 也回落到末位），破坏性确认再显式传 activeIndex 指向它，回车落下去就是
  // 取消而不是销毁操作。
  present({ title = "提示", caption = "", buttons = ["确定"], warn = false, activeIndex = 0 } = {}) {
    const buttonList = (Array.isArray(buttons) ? buttons : [buttons]).map((button) =>
      typeof button === "string" ? { label: button } : button
    );
    if (!buttonList.length) buttonList.push({ label: "确定" });
    const highlightIndex =
      Number.isInteger(activeIndex) && activeIndex >= 0 && activeIndex < buttonList.length ? activeIndex : 0;

    if (!this.layer || !this.layer.isConnected) {
      this.buildLayer();
      this.host?.append(this.layer);
    }

    const layer = this.layer;
    const modal = this.modal;
    const previousFocus = document.activeElement;

    this.title.textContent = title;
    this.caption.textContent = String(caption ?? "");
    this.buttons.replaceChildren();
    layer.classList.toggle("is-warn", Boolean(warn));
    layer.classList.remove("is-leaving");
    modal.classList.remove("is-leaving");
    layer.hidden = false;
    this.setBackgroundInert(true);

    return new Promise((resolve) => {
      let settled = false;

      const finish = (index) => {
        if (settled) return;
        settled = true;
        layer.classList.add("is-leaving");
        modal.classList.add("is-leaving");
        document.removeEventListener("keydown", onKeyDown);
        window.setTimeout(() => {
          layer.hidden = true;
          layer.classList.remove("is-leaving", "is-warn");
          modal.classList.remove("is-leaving");
          this.setBackgroundInert(false);
          if (this.detachOnClose) layer.remove();
          previousFocus?.focus?.({ preventScroll: true });
          resolve(index);
        }, LEAVE_MS);
      };

      const onKeyDown = (event) => {
        if (event.key === "Escape") {
          // Escape always resolves to the trailing (safe) button, which in a
          // destructive confirmation is the cancel one.
          event.preventDefault();
          finish(buttonList.length > 1 ? buttonList.length - 1 : 0);
        } else if (event.key === "Tab") {
          const focusable = Array.from(layer.querySelectorAll(FOCUSABLE)).filter(
            (element) => !element.inert && element.getClientRects().length > 0
          );
          if (!focusable.length) return;
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (!layer.contains(document.activeElement)) {
            event.preventDefault();
            first.focus();
          } else if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }
      };

      buttonList.forEach((button, index) => {
        const node = document.createElement("button");
        node.type = "button";
        node.className = "pcl-modal__button";
        if (buttonList.length > 1 && index === highlightIndex) {
          node.classList.add("pcl-modal__button--highlight");
          node.setAttribute("aria-current", "true");
        }
        if (warn && index === 0) node.classList.add("pcl-modal__button--red");
        node.textContent = button.label ?? "确定";
        node.addEventListener("click", () => finish(index));
        this.buttons.append(node);
      });

      document.addEventListener("keydown", onKeyDown);
      window.setTimeout(() => {
        const activeButton = this.buttons.children[highlightIndex] || this.buttons.querySelector("button");
        activeButton?.focus();
      }, 40);
    });
  }
}
