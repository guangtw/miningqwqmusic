export const render: (input: number, bytes: number, output: number, maxFrames: number, kernels: ArrayBuffer) => Promise<number>;
export const cancel: () => void;
export interface StreamResult { state: string; position: number; }
export const stream: (id: number, url: string, positionMs: number, volume: number, bank: ArrayBuffer, mining: boolean, eq: boolean) => Promise<StreamResult>;
export const streamControl: (id: number, action: number, resumeMs?: number) => number;
