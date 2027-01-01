import { connector } from "./connector";

export const { create, get, list, update, remove, resolve, createBound, getBound, removeBound, getPlacement } = connector.resourceType("worker");
