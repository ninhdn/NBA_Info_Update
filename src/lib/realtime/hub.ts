import type { LiveStreamEvent } from "@/lib/types";

type Subscriber = (event: LiveStreamEvent) => void;

class RealtimeHub {
  private subscribers = new Set<Subscriber>();

  subscribe(fn: Subscriber): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  broadcast(event: LiveStreamEvent): void {
    for (const sub of this.subscribers) {
      try {
        sub(event);
      } catch {
        this.subscribers.delete(sub);
      }
    }
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }
}

const globalForHub = globalThis as unknown as {
  __courtWireRealtimeHub?: RealtimeHub;
};

export function getRealtimeHub(): RealtimeHub {
  if (!globalForHub.__courtWireRealtimeHub) {
    globalForHub.__courtWireRealtimeHub = new RealtimeHub();
  }
  return globalForHub.__courtWireRealtimeHub;
}
