import { net } from "electron";
import { configureModelTransport } from "./model-gateway.js";

/** Chromium honors system proxy/PAC settings in both main and utility processes. */
export function configureElectronModelTransport(): void {
  configureModelTransport((input, init) => net.fetch(input instanceof URL ? input.href : input, {
    ...init,
    credentials: "omit",
    bypassCustomProtocolHandlers: true,
  }));
}
