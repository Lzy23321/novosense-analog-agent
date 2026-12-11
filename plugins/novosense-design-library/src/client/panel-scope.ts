/** Requests from one binding share a signal, including requests that finish after cancellation. */
export class PanelScopeGeneration {
  private controller = new AbortController()
  version = 0

  signal(local?: AbortSignal): AbortSignal {
    return local ? AbortSignal.any([this.controller.signal, local]) : this.controller.signal
  }

  invalidate() {
    this.version++
    this.controller.abort()
  }

  renew() {
    this.invalidate()
    this.controller = new AbortController()
  }
}
