import * as React from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { cn } from "@routeflow/ui/web";
import { PanelLoadError } from "./shared";

interface BoundaryProps {
  title: string;
  /** Refetch this widget's own query (if it has a shared one); the boundary resets either way. */
  onRetry?: () => void;
  /** Class that holds the widget's space while its error shows, so the page does not jump. */
  minH?: string;
  /** Cached reads this widget draws from: Retry resets them, so a bad cached answer is not drawn again. */
  queryKeys?: readonly QueryKey[];
  children: React.ReactNode;
}

/** A widget that throws is replaced by its own error line; the rest of the page keeps rendering. */
class WidgetBoundary extends React.Component<BoundaryProps, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  retry = () => {
    this.props.onRetry?.();
    this.setState({ failed: false });
  };
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div
        className={cn("rounded-lg border border-surface-border bg-white", this.props.minH)}
        data-testid="widget-error"
      >
        <PanelLoadError message={`Couldn't load ${this.props.title}.`} onRetry={this.retry} />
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
  const retry = () => {
    queryKeys?.forEach((queryKey) => void queryClient.resetQueries({ queryKey }));
    onRetry?.();
  };
  return (
    <div aria-busy={busy ? true : undefined}>
      <WidgetBoundary {...rest} onRetry={retry} />
    </div>
  );
}
