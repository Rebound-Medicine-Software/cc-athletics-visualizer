import { test, expect, mock } from 'bun:test';
import { createRealtimeSubscriptionManager } from './realtimeSubscription';

const flushTeardown = () => new Promise((resolve) => setTimeout(resolve, 10));

const createClient = (removeChannelImpl) => {
  const channels = [];
  const client = {
    channel: mock((name) => {
      const channel = {
        name,
        on: mock(() => channel),
        subscribe: mock(() => channel),
      };
      channels.push(channel);
      return channel;
    }),
    removeChannel: mock(removeChannelImpl ?? (async () => 'ok')),
    channels,
  };
  return client;
};

const options = { channelName: 'test_data-live', table: 'test_data', event: '*' };

test('concurrent consumers share one channel and one subscribe call', async () => {
  const client = createClient();
  const manager = createRealtimeSubscriptionManager(client);

  const stopFirst = manager.subscribe(options, () => {});
  const stopSecond = manager.subscribe(options, () => {});

  expect(client.channel).toHaveBeenCalledTimes(1);
  expect(client.channels[0].subscribe).toHaveBeenCalledTimes(1);

  stopFirst();
  await flushTeardown();
  expect(client.removeChannel).not.toHaveBeenCalled();

  stopSecond();
  await flushTeardown();
  expect(client.removeChannel).toHaveBeenCalledTimes(1);
});

test('an immediate StrictMode-style remount does not resubscribe or tear down', async () => {
  const client = createClient();
  const manager = createRealtimeSubscriptionManager(client);

  const stopFirst = manager.subscribe(options, () => {});
  stopFirst();
  const stopSecond = manager.subscribe(options, () => {});

  await flushTeardown();
  expect(client.channel).toHaveBeenCalledTimes(1);
  expect(client.channels[0].subscribe).toHaveBeenCalledTimes(1);
  expect(client.removeChannel).not.toHaveBeenCalled();

  stopSecond();
  await flushTeardown();
  expect(client.removeChannel).toHaveBeenCalledTimes(1);
});

test('a mount during async removal waits for a fresh channel', async () => {
  let finishRemoval;
  const removal = new Promise((resolve) => { finishRemoval = resolve; });
  const client = createClient(() => removal);
  const manager = createRealtimeSubscriptionManager(client);

  const stopFirst = manager.subscribe(options, () => {});
  stopFirst();
  await flushTeardown();
  expect(client.removeChannel).toHaveBeenCalledTimes(1);

  const stopSecond = manager.subscribe(options, () => {});
  expect(client.channel).toHaveBeenCalledTimes(1);

  finishRemoval('ok');
  await flushTeardown();
  expect(client.channel).toHaveBeenCalledTimes(2);
  expect(client.channels[1].subscribe).toHaveBeenCalledTimes(1);

  stopSecond();
  await flushTeardown();
});
