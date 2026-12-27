import { Component, type ErrorInfo, type ReactNode } from "react"

import { reportError } from "@/components/errors/report-error"

type Props = {
  children: ReactNode
  fallback: ReactNode
  /** When this changes, such as on navigation, the children are tried again. */
  resetKey?: string
}

type State = {
  hasError: boolean
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false }

  static getDerivedStateFromError(): State {
    return { hasError: true }
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    reportError(error, info)
  }

  componentDidUpdate(previousProps: Props, previousState: State) {
    // Only an error that was already on screen is cleared, so a navigation that
    // crashes is not immediately retried.
    if (
      this.state.hasError &&
      previousState.hasError &&
      previousProps.resetKey !== this.props.resetKey
    ) {
      this.setState({ hasError: false })
    }
  }

  render() {
    return this.state.hasError ? this.props.fallback : this.props.children
  }
}
