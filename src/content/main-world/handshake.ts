import { MainBridgeEndpoint, type PortLike } from '../bridge-channel';

// S-2: this script runs at document_start in the page's own JS world, so page scripts that run
// later share every prototype with it. Capture the primitives the private channel needs NOW,
// before any page script can patch them to observe the port (e.g. a patched
// MessagePort.prototype.postMessage or MessageEvent.prototype.data getter would receive `this`).
export const reflectApply = Reflect.apply;
function protoGetter(proto: object, name: string): (this: unknown) => unknown {
  const get = Object.getOwnPropertyDescriptor(proto, name)?.get;
  if (!get) throw new Error(`ChapterMind: missing ${name} getter`);
  return get as (this: unknown) => unknown;
}
export const msgEventData = protoGetter(MessageEvent.prototype, 'data');
export const msgEventPorts = protoGetter(MessageEvent.prototype, 'ports');
export const msgEventSource = protoGetter(MessageEvent.prototype, 'source');
export const msgEventOrigin = protoGetter(MessageEvent.prototype, 'origin');
export const eventStopImmediate = Event.prototype.stopImmediatePropagation;
const portPostMessage = MessagePort.prototype.postMessage;
export const portStart = MessagePort.prototype.start;
const portClose = MessagePort.prototype.close;
export const targetAddListener = EventTarget.prototype.addEventListener;
export const pageOrigin = window.location.origin;
export const pageWindow = window;

export function wrapPort(port: MessagePort): PortLike {
  return {
    postMessage: (message: unknown) => {
      reflectApply(portPostMessage, port, [message]);
    },
    close: () => {
      reflectApply(portClose, port, []);
    },
  };
}

export const bridge = new MainBridgeEndpoint();
