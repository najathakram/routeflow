import * as React from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { cn } from "@routeflow/ui/web";
import { PanelLoadError } from "./shared";

interface BoundaryProps {
  title: string;
  /** Refetch this widget's own query (if it has a shared one); the boundary resets either way. */
  onRetry?: () => void | Promise<unknown>;
  /** Class that holds the widget's space while its error shows, so the page does not jump. */
  minH?: string;
  /** Cached reads (resolved on Retry, so a mocked hook module still loads) this widget draws from: Retry resets them, so a bad cached answer is not drawn again. */
  queryKeys?: () => readonly QueryKey[];
  children: React.ReactNode;
}

/** A widget that throws is replaced by its own error line; the rest of the page keeps rendering. */
class WidgetBoundary extends React.Component<BoundaryProps, { failed: boolean; busy: boolean }> {
  state = { failed: false, busy: false };
  static getDerivedStateFromError() {
    return { failed: true, busy: false };
  }
  retry = async () => {
    this.setState({ busy: true });
    try {
      await this.props.onRetry?.();
    } finally {
      this.setState({ failed: false, busy: false });
    }
  };
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div
        className={cn("rounded-lg border border-surface-border bg-white", this.props.minH)}
        data-testid="widget-error"
      >
        <PanelLoadError
          message={`Couldn't load ${this.props.title}.`}
          onRetry={this.retry}
          busy={this.state.busy}
        />
      </div>
    );
  }
}

/** W-1497 B2: the one frame around every dashboard slot (error boundary, retry, busy state). */
export function WidgetFrame({
  busy,
  queryKeys,
  onRetry,
  ...rest
}: BoundaryProps & {
  /** The widget is still loading: assistive tech hears it as busy. */
  busy?: boolean;
}) {
  const queryClient = useQueryClient();
  const retry = async () => {
    const keys = queryKeys?.() ?? [];
    await Promise.all(keys.map((queryKey) => queryClient.resetQueries({ queryKey })));
    // The widget is not mounted while its error shows, so reset alone would not read again.
    await Promise.all(
      keys.map((queryKey) => queryClient.refetchQueries({ queryKey, type: "all" })),
    );
    await onRetry?.();
  };
  return (
    <div aria-busy={busy ? true : undefined}>
      <WidgetBoundary {...rest} onRetry={retry} />
    </div>
  );
}
