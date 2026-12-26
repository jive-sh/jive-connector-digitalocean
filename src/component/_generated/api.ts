/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as bootScript from "../bootScript.js";
import type * as connection from "../connection.js";
import type * as connector from "../connector.js";
import type * as credential from "../credential.js";
import type * as digitalOceanApi_impl from "../digitalOceanApi/impl.js";
import type * as digitalOceanApi_interface from "../digitalOceanApi/interface.js";
import type * as filesystems from "../filesystems.js";
import type * as hashing from "../hashing.js";
import type * as network from "../network.js";
import type * as recordFunctions from "../recordFunctions.js";
import type * as records from "../records.js";
import type * as reports from "../reports.js";
import type * as scopedCompute from "../scopedCompute.js";
import type * as signIn_impl from "../signIn/impl.js";
import type * as signIn_interface from "../signIn/interface.js";
import type * as sizes from "../sizes.js";
import type * as system from "../system.js";
import type * as workerRecord from "../workerRecord.js";
import type * as workerScope from "../workerScope.js";
import type * as workers from "../workers.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import { anyApi, componentsGeneric } from "convex/server";

const fullApi: ApiFromModules<{
  bootScript: typeof bootScript;
  connection: typeof connection;
  connector: typeof connector;
  credential: typeof credential;
  "digitalOceanApi/impl": typeof digitalOceanApi_impl;
  "digitalOceanApi/interface": typeof digitalOceanApi_interface;
  filesystems: typeof filesystems;
  hashing: typeof hashing;
  network: typeof network;
  recordFunctions: typeof recordFunctions;
  records: typeof records;
  reports: typeof reports;
  scopedCompute: typeof scopedCompute;
  "signIn/impl": typeof signIn_impl;
  "signIn/interface": typeof signIn_interface;
  sizes: typeof sizes;
  system: typeof system;
  workerRecord: typeof workerRecord;
  workerScope: typeof workerScope;
  workers: typeof workers;
}> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
> = anyApi as any;

export const components = componentsGeneric() as unknown as {};
