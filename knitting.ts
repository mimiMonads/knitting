// Exportables
import { workerMainLoop } from "./src/worker/loop.ts";
import {
  checkCompiledWorker,
  createPool,
  importTask,
  isMain,
  setModuleUrl,
  task,
} from "./src/api.ts";
import { Envelope } from "./src/common/envelope.ts";
import { KnittingError } from "./src/error.ts";
import {
  isNumericArray,
  NumericArray,
} from "./src/connections/numeric-array.ts";
export {
  checkCompiledWorker as checkCompiledWorker,
  createPool as createPool,
  Envelope as Envelope,
  importTask as importTask,
  isMain as isMain,
  isNumericArray as isNumericArray,
  KnittingError as KnittingError,
  NumericArray as NumericArray,
  setModuleUrl as setModuleUrl,
  task as task,
  workerMainLoop as workerMainLoop,
};
export type {
  EnvelopeBody as EnvelopeBody,
  EnvelopeHeader as EnvelopeHeader,
} from "./src/common/envelope.ts";
export type { KnittingErrorCode } from "./src/error.ts";
export type {
  CompiledWorkerCheck,
  CompiledWorkerOptions,
  CompiledWorkerSource,
} from "./src/types.ts";

export { KnitChannel } from "./src/channel/knit-channel.ts";
export type {
  KnitChannelConnectOptions,
  KnitChannelCreateOptions,
  KnitChannelFunctions,
  KnitChannelMessage,
  KnitChannelMetadata,
  KnitChannelProxy,
  KnitChannelSyncOptions,
  KnitChannelWaitStrategy,
} from "./src/channel/knit-channel.ts";
