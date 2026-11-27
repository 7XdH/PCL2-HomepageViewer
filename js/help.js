const XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

/**
 * 解码 XML 实体。刻意不用 textarea + innerHTML：标题来自远程 XAML，
 * 交给 HTML 解析器等于把一个不受信的注入面留在帮助链路上。
 * 这里只做字符级替换，未知实体原样保留（与 textarea 的旧行为一致）。
 */
const decodeXmlText = (value) =>
  String(value ?? "").replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body) => {
    if (body[0] === "#") {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return XML_ENTITIES[body.toLowerCase()] ?? match;
  });

const normalizeHelpAddress = (raw) =>
  String(raw ?? "")
    .trim()
    .replaceAll("\\", "/");

/**
 * PCL 的“打开帮助”事件通常指向帮助 JSON；真正的页面内容是同目录下同名 .xaml。
 * 与 .NET 的 Path.ChangeExtension 一致：支持 .json / .xaml，也支持无扩展名或
 * 其他扩展名的地址。只有 http(s) 地址会交给远程渲染器。
 */
export function resolveHelpUrls(raw) {
  const address = normalizeHelpAddress(raw);
  if (!/^https?:\/\//i.test(address)) return null;

  let url;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  const extension = url.pathname.match(/\.([^./]*)$/)?.[1]?.toLowerCase() || "";
  const basePath = extension ? url.pathname.replace(/\.[^./]*$/, "") : url.pathname;
  const jsonUrl = new URL(url);
  const xamlUrl = new URL(url);
  jsonUrl.pathname = `${basePath}.json`;
  xamlUrl.pathname = `${basePath}.xaml`;

  return {
    jsonUrl: jsonUrl.toString(),
    xamlUrl: xamlUrl.toString()
  };
}

export function resolveHelpXamlUrl(raw) {
  return resolveHelpUrls(raw)?.xamlUrl || "";
}

export function helpJsonTitle(source, fallback = "") {
  try {
    const data = JSON.parse(String(source ?? "").replace(/^\uFEFF/, ""));
    const title = typeof data?.Title === "string" ? data.Title.trim() : "";
    return title || fallback;
  } catch {
    return fallback;
  }
}

export function helpTitleFromXaml(xaml, fallback = "PCL 帮助") {
  const source = String(xaml ?? "");
  const patterns = [
    /<(?:[\w.-]+:)?MyCard\b[^>]*\bTitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
    /<(?:[\w.-]+:)?TextBlock\b[^>]*\bText\s*=\s*(?:"([^"]*)"|'([^']*)')/i
  ];
  for (const pattern of patterns) {
    const match = source.match(pattern);
    const title = match
      ? decodeXmlText(match[1] ?? match[2] ?? "")
          .replace(/\{[^}]*\}/g, "")
          .replace(/\s+/g, " ")
          .trim()
      : "";
    if (title) return title;
  }
  return fallback;
}
