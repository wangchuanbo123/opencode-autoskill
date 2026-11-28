export declare function operationSignal(): AbortSignal | undefined;
/** Some local host methods lack request options; cancellation still bounds our wait. */
export declare function abortable<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T>;
export declare function checkOperation(): void;
export declare function operationDelay(ms: number): Promise<void>;
export declare function withOperationDeadline<T>(ms: number, work: () => Promise<T>): Promise<T>;
