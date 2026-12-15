import { connector } from "./connector";

export const { create, get, list, update, remove, createFresh, getExact, removeExact } = connector.resourceType("filesystem");
