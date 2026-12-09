// A part of the workbench that fails to draw (a damaged document, a library that gives up) must not take the page
// with it: the failure stays in its own box, says what happened, and can be tried again.
import { Component, type ReactNode } from "react";
import { tr } from "../../shell/lib/i18n";

type Props = { children: ReactNode; /** shown again from scratch when this changes (another file, another tab) */ resetKey?: unknown; /** what to show in place of the box */ fallback?: ReactNode };
export class Guard extends Component<Props, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidUpdate(before: Props) { if (this.state.error && before.resetKey !== this.props.resetKey) this.setState({ error: null }); }
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;
    return (
      <div role="alert" className="grid h-full min-h-[140px] place-items-center p-6 text-center">
        <div className="max-w-sm">
          <p className="text-[13px] font-semibold text-ink">{tr("这一块没能显示出来", "This part could not be shown")}</p>
          <p className="num mt-1 break-words text-[11.5px] leading-relaxed text-mute">{String(error.message || error).slice(0, 300)}</p>
          <button type="button" onClick={() => this.setState({ error: null })} className="mt-3 rounded-md border border-line bg-card px-3 py-1 text-[12px] font-semibold text-ink-2 hover:border-ink hover:text-ink">{tr("再试一次", "Try again")}</button>
        </div>
      </div>
    );
  }
}
