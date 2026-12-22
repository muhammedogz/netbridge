import { Component, type ReactNode } from 'react';

interface Props {
  /** Drawn in place of the children once one of them threw. */
  fallback: (error: Error) => ReactNode;
  /** A new value gives the children another try. */
  resetKey?: string;
  children: ReactNode;
}

/**
 * Keeps an error to the part of the page it happened in. React would empty
 * the whole page, and captured traffic holds every oddity there is.
 */
export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state = { error: null };

  static getDerivedStateFromError(error: unknown): { error: Error } {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidUpdate(before: Props): void {
    if (this.state.error && before.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render(): ReactNode {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
  }
}
