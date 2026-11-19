#!/usr/bin/env bash
# Re-verify Aevum ground truth. Needs curl, jq and Foundry's cast. Read-only: it sends no transactions.
set -u
RPC=${RPC:-https://rpc-test.qday.info}
rpc() { curl -s -m 25 -X POST -H 'Content-Type: application/json' --data "$1" "$RPC"; }
call_init() { rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_call\",\"params\":[{\"data\":\"0x$1\"},\"latest\"]}"; echo; }
code() { r=$(rpc "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getCode\",\"params\":[\"$2\",\"latest\"]}" | jq -r .result); printf '%-30s %s  codeBytes=%s\n' "$1" "$2" "$(( (${#r}-2)/2 ))"; }

echo "== chain";  rpc '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'; echo
echo "== client"; rpc '{"jsonrpc":"2.0","id":1,"method":"web3_clientVersion","params":[]}'; echo
echo "== forkId"; rpc '{"jsonrpc":"2.0","id":1,"method":"zkevm_getForkId","params":[]}'; echo
echo "== batches (latest / verified)"
rpc '{"jsonrpc":"2.0","id":1,"method":"zkevm_batchNumber","params":[]}'; echo
rpc '{"jsonrpc":"2.0","id":1,"method":"zkevm_verifiedBatchNumber","params":[]}'; echo
echo "== latest block"
rpc '{"jsonrpc":"2.0","id":1,"method":"eth_getBlockByNumber","params":["latest",false]}' | jq '.result | {number, gasLimit, baseFeePerGas, blobGasUsed, requestsHash}'

echo "== opcodes (an error means unsupported)"
echo -n "PUSH0:  "; call_init 5f5f5260205ff3
echo -n "TSTORE: "; call_init 600160005d60005c60005260206000f3
echo -n "MCOPY:  "; call_init 602a6000526020600060205e60206020f3

echo "== contracts"
code "tUSD8"                  0x456569838f1d43009A91ebA4263147Afd7233483
code "EntryPoint v0.7"        0x0000000071727De22E5E9d8BAf0edAc6f37da032
code "Kernel v3.1 impl"       0xBAC849bB641841b44E965fB01A4Bf5F074f84b4D
code "Kernel v3.1 factory"    0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419
code "Kernel meta-factory"    0xd703aaE79538628d27099B8c4f621bE4CCd142d5
code "ECDSA validator"        0x845ADb2C711129d4f3966735eD98a9F09fC4cE57
code "Multicall3"             0xcA11bde05977b3631167028862bE2a173976CA11
code "Arachnid CREATE2"       0x4e59b44847b379578588920cA78FbF26c0B4956C
code "Permit2"                0x000000000022D473030F116dDEE9F6B43aC78BA3
code "MM DelegationManager"   0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3
code "ERC-8004 Identity (tn)" 0x8004A818BFB912233c491871b3d84c89A494BD9e

echo "== tUSD8"
T=0x456569838f1d43009A91ebA4263147Afd7233483
for sig in 'name()(string)' 'decimals()(uint8)' 'version()(string)' 'totalSupply()(uint256)' 'paused()(bool)'; do
  printf '%-24s %s\n' "$sig" "$(cast call --rpc-url "$RPC" $T "$sig" 2>&1 | head -1)"; done

echo "== bundler (bundler.qday.info is live Rundler as of 2026-11-16; bundler.qday.io was NXDOMAIN)"
for B in https://bundler.qday.info https://bundler.qday.io; do
  for m in eth_chainId eth_supportedEntryPoints rundler_maxPriorityFeePerGas; do
    printf '%-26s %-30s ' "$B" "$m"
    curl -s -m 15 -X POST -H 'Content-Type: application/json' "$B"       --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$m\",\"params\":[]}" || printf '(no response)'
    echo
  done
done

echo "== explorer stats"
curl -s -m 20 https://explorer-test.qday.info/api/v2/stats | jq '{average_block_time, total_transactions, transactions_today}'
