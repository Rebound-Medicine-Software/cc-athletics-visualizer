import { supabase } from '@/integrations/supabase/client';
import type {
  RealtimePostgresChangesFilter,
  RealtimePostgresChangesPayload,
} from '@supabase/supabase-js';

type PostgresChangeEvent = 'INSERT' | 'UPDATE' | 'DELETE' | '*';
type ChangePayload = RealtimePostgresChangesPayload<Record<string, unknown>>;
type ChangeCallback = (payload: ChangePayload) => void;
type PostgresListener = (
  type: 'postgres_changes',
  filter: RealtimePostgresChangesFilter<PostgresChangeEvent>,
  callback: ChangeCallback,
) => void;

export interface PostgresChangeSubscription {
  channelName: string;
  table: string;
  event?: PostgresChangeEvent;
  schema?: string;
  filter?: string;
  private?: boolean;
}

interface RealtimeSubscriptionClient {
  channel: typeof supabase.channel;
  removeChannel: typeof supabase.removeChannel;
}

interface Binding {
  listeners: Set<ChangeCallback>;
}

interface ChannelEntry {
  channel: ReturnType<typeof supabase.channel>;
  bindings: Map<string, Binding>;
  started: boolean;
  teardownTimer: ReturnType<typeof setTimeout> | null;
  removal: Promise<void> | null;
}

const bindingKey = (options: PostgresChangeSubscription) => JSON.stringify({
  event: options.event ?? 'INSERT',
  schema: options.schema ?? 'public',
  table: options.table,
  filter: options.filter,
});

/**
 * Supabase returns the existing channel when the same topic is requested twice.
 * Share that instance instead of calling subscribe() again, and defer teardown by
 * one tick so React StrictMode's cleanup/setup cycle reuses the active channel.
 */
export const createRealtimeSubscriptionManager = (client: RealtimeSubscriptionClient) => {
  const entries = new Map<string, ChannelEntry>();

  const hasListeners = (entry: ChannelEntry) =>
    [...entry.bindings.values()].some((binding) => binding.listeners.size > 0);

  const scheduleTeardown = (channelName: string, entry: ChannelEntry) => {
    if (entry.teardownTimer || entry.removal) return;

    entry.teardownTimer = setTimeout(() => {
      entry.teardownTimer = null;
      if (hasListeners(entry)) return;

      entry.removal = (async () => {
        try {
          await client.removeChannel(entry.channel);
        } catch (error) {
          console.warn(`Failed to remove realtime channel ${channelName}`, error);
        } finally {
          if (entries.get(channelName) === entry) entries.delete(channelName);
          entry.removal = null;
        }
      })();
    }, 0);
  };

  const subscribe = (options: PostgresChangeSubscription, onChange: ChangeCallback) => {
    let disposed = false;
    let attachedEntry: ChannelEntry | null = null;
    let attachedBindingKey = '';

    const attach = () => {
      if (disposed) return;

      const existing = entries.get(options.channelName);
      if (existing?.removal) {
        // A new mount can arrive while the old channel's async unsubscribe is
        // still pending. Wait for its removal before creating a fresh instance.
        void existing.removal.then(attach, attach);
        return;
      }

      let entry = existing;
      if (!entry) {
        entry = {
          channel: client.channel(options.channelName, {
            config: { private: options.private ?? false },
          }),
          bindings: new Map(),
          started: false,
          teardownTimer: null,
          removal: null,
        };
        entries.set(options.channelName, entry);
      }

      if (entry.teardownTimer) {
        clearTimeout(entry.teardownTimer);
        entry.teardownTimer = null;
      }

      const key = bindingKey(options);
      let binding = entry.bindings.get(key);
      if (!binding) {
        binding = { listeners: new Set() };
        entry.bindings.set(key, binding);
        const listenerChannel = entry.channel as unknown as { on: PostgresListener };
        listenerChannel.on('postgres_changes', {
          event: options.event ?? 'INSERT',
          schema: options.schema ?? 'public',
          table: options.table,
          ...(options.filter ? { filter: options.filter } : {}),
        }, (payload) => {
          [...binding!.listeners].forEach((listener) => listener(payload));
        });
      }

      binding.listeners.add(onChange);
      attachedEntry = entry;
      attachedBindingKey = key;

      if (!entry.started) {
        entry.started = true;
        entry.channel.subscribe();
      }
    };

    attach();

    return () => {
      if (disposed) return;
      disposed = true;
      if (!attachedEntry) return;

      const binding = attachedEntry.bindings.get(attachedBindingKey);
      binding?.listeners.delete(onChange);
      if (!hasListeners(attachedEntry)) {
        scheduleTeardown(options.channelName, attachedEntry);
      }
    };
  };

  return { subscribe };
};

const manager = createRealtimeSubscriptionManager(supabase);

export const subscribeToPostgresChanges = (
  options: PostgresChangeSubscription,
  onChange: ChangeCallback,
) => manager.subscribe(options, onChange);
