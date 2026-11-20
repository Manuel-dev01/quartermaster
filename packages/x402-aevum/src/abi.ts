import { parseAbi, parseAbiParameters } from "viem";

/** tUSD8 (FiatToken v2.2): the parts the facilitator uses. Bytes-signature overloads accept ERC-1271 payers. */
export const tusd8Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)",
  "function receiveWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
  "event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)",
  "error Error(string)",
]);

export const erc1271Abi = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);

const DELEGATION_TUPLE =
  "(address delegate, address delegator, bytes32 authority, (address enforcer, bytes terms, bytes args)[] caveats, uint256 salt, bytes signature)";

/** `abi.encode(Delegation[])`: the permission context the MetaMask DelegationManager expects. */
export const delegationArrayParams = parseAbiParameters(`${DELEGATION_TUPLE}[]`);

export const delegationManagerAbi = parseAbi([
  "struct Caveat { address enforcer; bytes terms; bytes args; }",
  "struct Delegation { address delegate; address delegator; bytes32 authority; Caveat[] caveats; uint256 salt; bytes signature; }",
  "function redeemDelegations(bytes[] _permissionContexts, bytes32[] _modes, bytes[] _executionCallDatas)",
  "function disabledDelegations(bytes32 delegationHash) view returns (bool)",
  "function getDelegationHash(Delegation delegation) pure returns (bytes32)",
  "function getDomainHash() view returns (bytes32)",
  "function disableDelegation(Delegation delegation)",
  "function paused() view returns (bool)",
  "error CannotUseADisabledDelegation()",
  "error InvalidAuthority()",
  "error InvalidDelegate()",
  "error InvalidDelegator()",
  "error InvalidEOASignature()",
  "error InvalidERC1271Signature()",
  "error EmptySignature()",
  "error BatchDataLengthMismatch()",
  "error EnforcedPause()",
  "error Error(string)",
  "error Panic(uint256)",
]);

export const limitedCallsAbi = parseAbi([
  "function callCounts(address delegationManager, bytes32 delegationHash) view returns (uint256)",
]);

export const kernelAbi = parseAbi([
  "function initialize(bytes21 rootValidator, address hook, bytes validatorData, bytes hookData, bytes[] initConfig)",
  "function installModule(uint256 moduleType, address module, bytes initData) payable",
  "function isModuleInstalled(uint256 moduleType, address module, bytes additionalContext) view returns (bool)",
]);

export const kernelFactoryAbi = parseAbi([
  "function createAccount(bytes data, bytes32 salt) payable returns (address)",
  "function getAddress(bytes data, bytes32 salt) view returns (address)",
]);
