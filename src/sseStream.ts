import * as http from "node:http";

export type SseEventType = "activity-updated" | "counters-updated" | "pending-changed" | "message";

export interface SseEvent {
  type: SseEventType;
  data: string;
}

export type TokenProvider = () => Promise<string>;

export class SseStream {
  private req: http.ClientRequest | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  // Per-connection guard. scheduleReconnect() is called from BOTH res.on('end')
  // AND req.on('error'); when the daemon drops the socket those fire in
  // sequence on the same request, so without this flag we'd stack two
  // reconnect timers (and since the old code overwrote the timer handle
  // without clearing the previous one, both would fire — doubling the SSE
  // connection count on every cycle). Reset at the start of every doConnect.
  private settled = false;

  connect(
    host: string,
    port: number,
    tokenProvider: TokenProvider,
    onEvent: (event: SseEvent) => void,
    onError?: (err: Error) => void,
  ): void {
    this.stopped = false;
    void this.doConnect(host, port, tokenProvider, onEvent, onError);
  }

  private async doConnect(
    host: string,
    port: number,
    tokenProvider: TokenProvider,
    onEvent: (event: SseEvent) => void,
    onError?: (err: Error) => void,
  ): Promise<void> {
    this.settled = false;
    const token = await tokenProvider();
    // If disconnect() was called while we awaited the token, abort instead
    // of opening a socket no one will close.
    if (this.stopped) return;
    const options: http.RequestOptions = {
      hostname: host,
      port,
      path: "/api/events",
      method: "GET",
      headers: {
        Accept: "text/event-stream",
        ...(token ? { "X-SigmaShake-Token": token } : {}),
        "Cache-Control": "no-cache",
      },
    };

    this.req = http.request(options, (res) => {
      res.setEncoding("utf8");
      // SSE framing: a single event is a sequence of `field: value` lines
      // terminated by a blank line. The previous implementation fired
      // onEvent on every `data:` line independently — that splits any
      // multi-line data payload into N partial events, and pairs the
      // event-type with only the first one because the type was reset
      // after each `data:` line. Now we accumulate `data:` segments into
      // dataBuf and emit one event per blank-line terminator, matching
      // the SSE spec.
      let buffer = "";
      let eventType: SseEventType = "message";
      let dataBuf: string[] = [];

      const flush = (): void => {
        if (dataBuf.length === 0 && eventType === "message") return;
        onEvent({ type: eventType, data: dataBuf.join("\n") });
        eventType = "message";
        dataBuf = [];
      };

      res.on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const rawLine of lines) {
          // Strip an optional trailing CR per the SSE spec (CRLF framing).
          const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
          if (line === "") {
            flush();
          } else if (line.startsWith(":")) {
            // SSE comment — ignored, often used as a keep-alive heartbeat.
          } else if (line.startsWith("event:")) {
            eventType = line.slice(6).trim() as SseEventType;
          } else if (line.startsWith("data:")) {
            // SSE allows exactly one optional space after the colon; preserve
            // internal whitespace.
            const v = line.slice(5);
            dataBuf.push(v.startsWith(" ") ? v.slice(1) : v);
          }
        }
      });

      res.on("end", () => {
        flush();
        this.scheduleReconnect(host, port, tokenProvider, onEvent, onError);
      });
    });

    this.req.on("error", (err) => {
      onError?.(err);
      this.scheduleReconnect(host, port, tokenProvider, onEvent, onError);
    });

    this.req.end();
  }

  private scheduleReconnect(
    host: string,
    port: number,
    tokenProvider: TokenProvider,
    onEvent: (event: SseEvent) => void,
    onError?: (err: Error) => void,
  ): void {
    // Idempotent per connection: end+error firing for the same socket
    // would otherwise queue two reconnects. `settled` is reset at the
    // start of every doConnect, so the next cycle is free to schedule.
    if (this.settled || this.stopped) return;
    this.settled = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) void this.doConnect(host, port, tokenProvider, onEvent, onError);
    }, 5000);
  }

  disconnect(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.req?.destroy();
    this.req = null;
  }
}
