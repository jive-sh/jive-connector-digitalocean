import { connector } from "./connector";

export const { create, get, list, update, remove, resolve, createFresh, getExact, removeExact } = connector.resourceType("filesystem");
