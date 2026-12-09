import { connector } from "./connector";

export const { status, forOrganization, types, forget, allow, issue, sealedOf, beginRefresh, reseal, releaseRefresh } = connector.connection;
export const store: typeof connector.connection.store = connector.connection.store;
export const ofOrganization: typeof connector.connection.ofOrganization = connector.connection.ofOrganization;
export const activateAdditionalAccounts: typeof connector.connection.activateAdditionalAccounts = connector.connection.activateAdditionalAccounts;
export const additionalAccountsActive: typeof connector.connection.additionalAccountsActive = connector.connection.additionalAccountsActive;
export const connect: typeof connector.connection.connect = connector.connection.connect;
export const connectShared: typeof connector.connection.connectShared = connector.connection.connectShared;
export const request: typeof connector.connection.request = connector.connection.request;
export const offers: typeof connector.connection.offers = connector.connection.offers;
export const exportSealed: typeof connector.connection.exportSealed = connector.connection.exportSealed;
export const importSealed: typeof connector.connection.importSealed = connector.connection.importSealed;
export const disconnect: typeof connector.connection.disconnect = connector.connection.disconnect;
export const authorized: typeof connector.connection.authorized = connector.connection.authorized;
