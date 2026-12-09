// Markdown as the agent writes it, drawn while it is still arriving. The renderer is streamdown (Vercel's
// open-source renderer for streamed model output) with shiki for code and Mermaid for diagrams; this file is where
// it meets this site: its words in both languages, and what a link or a picture in the agent's text may do.
//
// What the model writes can come from a page it read. So a picture from another site is never loaded by itself (its
// address could carry what the conversation knows to that site): it is shown as a link the owner may open, and
// opening any link to another site asks first. A relative address is a file of the conversation's workspace.
import { useEffect, useState, type ComponentProps } from "react";
import { Streamdown, defaultComponents, defaultRehypePlugins, type PluginConfig } from "streamdown";
import { code } from "@streamdown/code";
import { cjk } from "@streamdown/cjk";
import "streamdown/styles.css";
import { tr } from "../../shell/lib/i18n";
import { WorkspaceImage } from "../components/WorkspaceImage";
import { openFile } from "./store";

let diagrams: PluginConfig["mermaid"] | null = null, loading: Promise<void> | null = null;
/** Mermaid is large, and most messages have no diagram: it is fetched when the first one appears. */
function useDiagrams(text: string) {
  const wanted = text.includes("```mermaid");
  const [, redraw] = useState(0);
  useEffect(() => {
    if (!wanted || diagrams) return;
    loading ??= import("@streamdown/mermaid").then(m => { diagrams = m.mermaid; });
    let alive = true;
    loading.then(() => { if (alive) redraw(n => n + 1); }, () => { loading = null; });
    return () => { alive = false; };
  }, [wanted]);
  return wanted ? diagrams : null;
}

// Relative addresses are resolved against a host that can never exist (RFC 6761), from the folder they are written
// in, and recognised by it afterwards: the renderer's own check lets nothing relative through otherwise.
const WORK = "https://workspace.invalid";
/** The file of the workspace an address stands for; null for an address of another site, or one within the page. */
function workspacePath(u: unknown): string | null {
  if (typeof u !== "string" || !u || u.startsWith("#")) return null;
  let p = u;
  if (u.startsWith(`${WORK}/`)) p = u.slice(WORK.length);
  else if (/^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith("//")) return null;
  p = p.split(/[?#]/)[0];
  try { p = decodeURIComponent(p); } catch { /* as written */ }
  return p.replace(/^(\.?\/)+/, "").replace(/^work\//, "");
}
const hardened = new Map<string, unknown[]>();
/** The renderer's own safety steps, told where relative addresses start from. */
function rehypeFrom(base: string) {
  let plugins = hardened.get(base);
  if (!plugins) {
    const origin = `${WORK}/${base ? `${base.split("/").filter(Boolean).map(encodeURIComponent).join("/")}/` : ""}`;
    plugins = Object.entries(defaultRehypePlugins).map(([name, plugin]) => (name === "harden" && Array.isArray(plugin) ? [plugin[0], { ...(plugin[1] as object), defaultOrigin: origin }] : plugin));
    hardened.set(base, plugins);
  }
  return plugins;
}
const PICTURE = /\.(png|jpe?g|gif|webp)$/i;
const words = () => ({
  close: tr("关闭", "Close"), copied: tr("已复制", "Copied"), copyCode: tr("复制代码", "Copy code"), copyLink: tr("复制链接", "Copy link"),
  copyTable: tr("复制表格", "Copy table"), copyTableAsCsv: tr("复制为 CSV", "Copy as CSV"), copyTableAsMarkdown: tr("复制为 Markdown", "Copy as Markdown"), copyTableAsTsv: tr("复制为 TSV", "Copy as TSV"),
  downloadDiagram: tr("下载图表", "Download diagram"), downloadDiagramAsMmd: tr("下载 MMD", "Download MMD"), downloadDiagramAsPng: tr("下载 PNG", "Download PNG"), downloadDiagramAsSvg: tr("下载 SVG", "Download SVG"),
  downloadFile: tr("下载文件", "Download file"), downloadImage: tr("下载图片", "Download image"), downloadTable: tr("下载表格", "Download table"), downloadTableAsCsv: tr("下载 CSV", "Download CSV"), downloadTableAsMarkdown: tr("下载 Markdown", "Download Markdown"),
  errorMermaid: tr("这张图画不出来", "This diagram could not be drawn"), exitFullscreen: tr("退出全屏", "Exit full screen"),
  externalLinkWarning: tr("这个链接会打开别的网站：", "This link leaves for another site:"), imageNotAvailable: tr("图片打不开", "The image is not available"),
  mermaidAriaLabel: tr("Mermaid 图表", "Mermaid diagram"), openExternalLink: tr("打开外部链接？", "Open the external link?"), openLink: tr("打开链接", "Open link"),
  resetView: tr("还原", "Reset view"), viewFullscreen: tr("全屏查看", "Full screen"), zoomIn: tr("放大", "Zoom in"), zoomOut: tr("缩小", "Zoom out"),
});

type Props = {
  text: string;
  /** still being written: unfinished Markdown is closed for display, and a caret follows the last word */
  streaming?: boolean;
  /** the conversation whose workspace relative links and pictures point into */
  session?: string;
  /** the folder of the workspace that relative addresses start from (a document's own folder; the top for a message) */
  base?: string;
  className?: string;
};
export default function Markdown({ text, streaming = false, session, base = "", className = "" }: Props) {
  const mermaid = useDiagrams(text);
  const Link = defaultComponents.a, Picture = defaultComponents.img;
  return (
    <Streamdown mode={streaming ? "streaming" : "static"} isAnimating={streaming} caret={streaming ? "block" : undefined} parseIncompleteMarkdown={streaming}
      className={`md min-w-0 ${className}`} plugins={{ code, cjk, ...(mermaid && { mermaid }) }} shikiTheme={["github-light", "github-dark"]} lineNumbers={false}
      translations={words()} rehypePlugins={rehypeFrom(base) as any}
      components={{
        a: ({ node, href, children, ...rest }: ComponentProps<"a"> & { node?: unknown }) => {
          const path = workspacePath(href);
          if (path === null) return <Link href={href} {...rest}>{children}</Link>;
          return session && path
            ? <button type="button" onClick={() => openFile(session, path)} title={tr(`在工作台里打开 ${path}`, `Open ${path} in the workbench`)} className="font-semibold text-seal underline underline-offset-2 hover:text-seal-deep">{children}</button>
            : <span>{children}</span>;
        },
        img: ({ node, src, alt, ...rest }: ComponentProps<"img"> & { node?: unknown }) => {
          if (typeof src === "string" && src.startsWith("data:image/")) return <Picture src={src} alt={alt} {...rest} />;
          const path = workspacePath(src);
          if (path !== null && !(session && path)) return <span className="text-mute">{alt || tr("图片", "Picture")}</span>;
          if (session && path) {
            return PICTURE.test(path)
              ? <WorkspaceImage session={session} path={path} className="max-h-72 max-w-full" onOpen={() => openFile(session, path)} title={tr(`在工作台里打开 ${path}`, `Open ${path} in the workbench`)} />
              : <button type="button" onClick={() => openFile(session, path)} className="font-semibold text-seal underline underline-offset-2">{alt || path}</button>;
          }
          let host = ""; try { host = new URL(String(src)).host; } catch { /* not an address */ }
          return host ? <Link href={String(src)} title={tr("别的网站的图片不会自动加载", "Pictures from other sites are not loaded by themselves")}>{tr("图片", "Picture")}{alt ? ` · ${alt}` : ""} ({host})</Link> : <span className="text-mute">{alt || tr("图片", "Picture")}</span>;
        },
      }}>
      {text}
    </Streamdown>
  );
}
