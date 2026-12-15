/** Connection lifecycle grant; never restored from disk. Disconnect revokes it immediately. */
let connected = false;
export const browserToolsConnected = (): boolean => connected;
export function setBrowserToolsConnected(value: boolean): void { connected = value; }
