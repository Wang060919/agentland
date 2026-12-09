// The Markdown renderer, fetched when the first message needs it; until then the text is shown as it is.
// If the renderer ever gives up on a message, its words are still shown.
import { lazy, Suspense, type ComponentProps } from "react";
import { Guard } from "./Guard";

const Inner = lazy(() => import("./Markdown"));
type Props = ComponentProps<typeof Inner>;
export function Md(props: Props) {
  const plain = <div className={`whitespace-pre-wrap ${props.className ?? ""}`}>{props.text}</div>;
  return <Guard fallback={plain}><Suspense fallback={plain}><Inner {...props} /></Suspense></Guard>;
}
