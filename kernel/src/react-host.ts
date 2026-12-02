// What the kernel's React renderer (./react-fb) uses from here: the
// parts of react-reconciler's host config that don't depend on what the
// renderer draws on (scheduling, update priorities, the features we don't
// support), and creating a root.
import { print } from "jsos:intrinsics";
import type { ReactNode } from "react";
import { clearTimeout, console, queueMicrotask, setTimeout } from "./globals";

const NoEventPriority = 0;
const DefaultEventPriority = 32;

/**
 * The renderer-independent host config entries. A renderer spreads this into
 * its own config and adds the tree operations (createInstance, appendChild,
 * commitUpdate, ...) for a renderer that mutates its tree in place
 * (supportsMutation), without hydration, persistence or resources.
 */
export function baseHostConfig(name: string, isPrimaryRenderer: boolean) {
  let updatePriority = NoEventPriority;
  return {
    rendererPackageName: name,
    rendererVersion: "0.1.0",
    supportsMutation: true,
    supportsPersistence: false,
    supportsHydration: false,
    supportsMicrotasks: true,
    // Two renderers can't both be primary: React keeps context values for
    // the primary one and the secondary one in separate fields.
    isPrimaryRenderer,
    noTimeout: -1,
    scheduleTimeout: setTimeout,
    cancelTimeout: clearTimeout,
    scheduleMicrotask: queueMicrotask,
    NotPendingTransition: null,
    HostTransitionContext: null as unknown,

    finalizeInitialChildren: () => false,
    shouldSetTextContent: () => false,
    getPublicInstance: (instance: unknown) => instance,
    prepareForCommit: () => null,
    preparePortalMount: () => {},
    resetTextContent: () => {},
    detachDeletedInstance: () => {},
    commitMount: () => {},

    setCurrentUpdatePriority: (p: number) => {
      updatePriority = p;
    },
    getCurrentUpdatePriority: () => updatePriority,
    resolveUpdatePriority: () =>
      updatePriority !== NoEventPriority
        ? updatePriority
        : DefaultEventPriority,
    resolveEventType: () => null,
    resolveEventTimeStamp: () => -1.1,
    trackSchedulerEvent: () => {},
    shouldAttemptEagerTransition: () => false,
    requestPostPaintCallback: () => {},
    maySuspendCommit: () => false,
    maySuspendCommitOnUpdate: () => false,
    maySuspendCommitInSyncRender: () => false,
    preloadInstance: () => true,
    startSuspendingCommit: () => {},
    suspendInstance: () => {},
    waitForCommitToBeReady: () => null,
    getSuspendedCommitReason: () => null,
    resetFormInstance: () => {},
    getInstanceFromNode: () => null,
    beforeActiveInstanceBlur: () => {},
    afterActiveInstanceBlur: () => {},
    prepareScopeUpdate: () => {},
    getInstanceFromScope: () => null,
    bindToConsole:
      (methodName: "log" | "warn" | "error", args: unknown[]) => () =>
        console[methodName](...args),
  };
}

const ConcurrentRoot = 1;

/** Renders `element` into a new concurrent root on `container`; returns the root. */
export function renderRoot(
  reconciler: any,
  container: unknown,
  element: ReactNode,
  onUncaughtError: (error: unknown) => void,
): unknown {
  const root = reconciler.createContainer(
    container,
    ConcurrentRoot,
    null, // hydration callbacks
    false, // strict mode
    null, // concurrentUpdatesByDefault
    "", // identifier prefix
    onUncaughtError,
    (error: unknown) => print(`caught: ${error}`),
    (error: unknown) => print(`recoverable: ${error}`),
    () => {}, // default transition indicator
  );
  reconciler.updateContainer(element, root, null, null);
  return root;
}
