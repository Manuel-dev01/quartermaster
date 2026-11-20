/** Pull a readable revert reason out of a viem error (Error(string), custom errors of the DelegationManager, or node text). */
import { BaseError, decodeErrorResult, type Hex } from "viem";
import { delegationManagerAbi } from "./abi";

export function revertReason(err: unknown): string | undefined {
  if (!(err instanceof BaseError)) return err instanceof Error ? err.message : undefined;
  const withData = err.walk((e) => typeof (e as { data?: unknown }).data === "string" && /^0x[0-9a-f]*$/i.test((e as { data: string }).data)) as
    | { data: Hex }
    | null;
  if (withData && withData.data.length >= 10) {
    try {
      const d = decodeErrorResult({ abi: delegationManagerAbi, data: withData.data });
      if (d.errorName === "Error") return String(d.args?.[0]);
      if (d.errorName === "Panic") return `panic ${String(d.args?.[0])}`;
      return `${d.errorName}()`;
    } catch {
      /* fall through to the text */
    }
  }
  const text = `${err.shortMessage ?? ""} ${err.details ?? ""}`;
  const m = /reverted(?: with reason string)?:?\s*['"]?([^'"\n]+)['"]?/i.exec(text);
  return (m?.[1] ?? err.details ?? err.shortMessage)?.trim();
}

/** Is this an execution revert (deterministic), as opposed to a transport problem? */
export function isRevert(err: unknown): boolean {
  if (!(err instanceof BaseError)) return false;
  const text = `${err.name} ${err.shortMessage} ${err.details ?? ""}`;
  return /revert|ContractFunctionExecutionError|CallExecutionError|EstimateGasExecutionError|execution reverted/i.test(text);
}
