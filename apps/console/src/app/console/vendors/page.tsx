"use client";
/** Vendor catalog with ERC-8004 verification. */
import { ErrorNote } from "@/components/bare";
import { useVendors } from "@/hooks";
import { shortAddress } from "@/lib/format";

export default function VendorsPage() {
  const v = useVendors();
  return (
    <>
      <h1>Vendors</h1>
      <ErrorNote error={v.error} />
      <table>
        <thead>
          <tr>
            <th scope="col">Vendor</th>
            <th scope="col">Price</th>
            <th scope="col">ERC-8004</th>
            <th scope="col">Pays to</th>
            <th scope="col">What it sells</th>
          </tr>
        </thead>
        <tbody>
          {v.vendors.map((x) => (
            <tr key={x.key}>
              <td>{x.name}</td>
              <td>{x.price} tUSD8</td>
              <td data-tone={x.verified ? "good" : "bad"}>
                {x.verified ? "Verified" : "Not verified"} (agent {x.agentId}){x.verifiedReason ? `: ${x.verifiedReason}` : ""}
              </td>
              <td className="mono">{shortAddress(x.payTo)}</td>
              <td>{x.description}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
