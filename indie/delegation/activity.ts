import type { AgentSessionEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { selectorText } from "@lanej/pi-components";
import { z } from "zod";
import { State, type Attempt } from "./contracts.ts";

const argumentsSchema = z.object({ path: z.string().optional(), query: z.string().optional() });
const outputSchema = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) });
export const plain = (text: string) => selectorText(text).replace(/\p{Bidi_Control}/gu, "");
export const inline = (text: string) => plain(text).replace(/\s+/gu, " ").trim();

export function inBackground(tui: boolean, research: boolean, background: boolean, wait?: boolean): boolean {
  if (!tui || research) return false;
  return wait === undefined ? background : !wait;
}

export interface Activity {
  kind: "user" | "call" | "output" | "error" | "message";
  text: string;
}

// Only public text and snapshot-tool observations enter this bounded, session-local preview.
// Pi retains the full child transcript independently of the view.
export class DelegateActivity {
  readonly entries: Activity[] = [];
  started = Date.now();
  ended: number | undefined;
  draft = "";
  opening = false;
  queued: string | undefined;
  notice = "";
  activity = "Allocating checkout";
  calls = 0;
  private streaming: Activity | undefined;
  private readonly tools = new Map<string, Activity>();

  constructor(
    readonly attempt: Attempt,
    public brief: string,
  ) {}

  begin(message: string) {
    this.opening = false;
    this.started = Date.now();
    this.ended = undefined;
    this.streaming = undefined;
    this.tools.clear();
    this.calls = 0;
    this.notice = "";
    this.activity = "Resuming";
    this.append("user", message);
  }

  replay(entries: readonly SessionEntry[]) {
    for (const entry of entries) {
      if (entry.type !== "message") continue;
      const message = entry.message;
      if (message.role === "user") {
        const text =
          typeof message.content === "string"
            ? message.content
            : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
        if (this.brief === "") this.brief = text;
        else this.append("user", text);
      } else if (message.role === "assistant") {
        for (const part of message.content) {
          if (part.type === "text") this.append("message", part.text.slice(-16_000));
          if (part.type === "toolCall") {
            this.observe({
              type: "tool_execution_start",
              toolCallId: part.id,
              toolName: part.name,
              args: part.arguments,
            });
          }
        }
      } else if (message.role === "toolResult") {
        this.observe({
          type: "tool_execution_end",
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          result: message,
          isError: message.isError,
        });
      }
    }
  }

  get state(): State | "running" {
    if (this.ended === undefined && this.attempt.session !== undefined) return "running";
    return this.attempt.state;
  }

  observe(event: AgentSessionEvent): void {
    if (event.type === "message_start" && event.message.role === "assistant") {
      this.streaming = undefined;
      if (this.calls === 0) this.activity = "Working";
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      if (!this.streaming) this.streaming = this.append("message", "");
      this.streaming.text = (this.streaming.text + event.assistantMessageEvent.delta).slice(-16_000);
      this.activity = "Writing";
    }
    if (event.type === "tool_execution_start") {
      const args = argumentsSchema.safeParse(event.args).data;
      this.activity = inline([event.toolName, args?.path, args?.query].filter(Boolean).join(" ")).slice(0, 500);
      this.calls++;
      this.tools.set(event.toolCallId, this.append("call", this.activity));
    }
    if (event.type === "tool_execution_end") {
      const call = this.tools.get(event.toolCallId);
      this.tools.delete(event.toolCallId);
      const last = (event.isError ? "Failed · " : "Last · ") + (call?.text ?? inline(event.toolName));
      this.activity = Array.from(this.tools.values()).at(-1)?.text ?? last;
      const result = outputSchema.safeParse(event.result).data;
      const text = result?.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n") ?? "";
      const sample = plain(text.slice(0, 1500)).trimEnd().split("\n");
      const truncated = text.length > 1500 || sample.length > 6;
      const output = sample.slice(0, 6).join("\n") + (truncated ? "\n…" : "");
      // Parallel tool results can arrive in a different order than their calls.
      const index = call ? this.entries.indexOf(call) : -1;
      const kind = event.isError ? "error" : "output";
      if (index < 0) this.append(kind, output);
      else this.append(kind, output, index + 1);
    }
  }

  finish(result: string): void {
    this.ended = Date.now();
    this.activity = "";
    if (this.attempt.state !== State.Complete) this.append("error", plain(result.slice(0, 2000)));
    else if (this.entries.at(-1)?.kind !== "message") {
      this.append("message", plain(result.slice(0, 16_000)));
    }
  }

  private append(kind: Activity["kind"], text: string, index = this.entries.length): Activity {
    const entry = { kind, text };
    this.entries.splice(index, 0, entry);
    if (this.entries.length > 48) this.entries.shift();
    return entry;
  }
}
