import { useSyncExternalStore } from 'react';
import { getBridgeEnv, subscribeBridgeEnv } from './dsh-bridge';

export function useBridgeEnv() {
  return useSyncExternalStore(subscribeBridgeEnv, getBridgeEnv, getBridgeEnv);
}
