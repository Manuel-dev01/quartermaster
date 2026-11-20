// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { ERC20 } from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import { SignatureChecker } from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { ExecutionLib } from "@erc7579/lib/ExecutionLib.sol";
import { ModeCode } from "@metamask/delegation-framework/utils/Types.sol";

/// Local stand-in for tUSD8 (Circle FiatToken v2.2): 6 decimals, EIP-3009 bytes-signature overloads with
/// ERC-1271 payers, and FiatToken's revert strings. Fork tests use the real token.
contract MockFiatToken is ERC20 {
    bytes32 public constant TRANSFER_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 public constant RECEIVE_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    mapping(address => mapping(bytes32 => bool)) public authorizationState;

    constructor() ERC20("tUSD8", "tUSD8") { }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("tUSD8"),
                keccak256("2"),
                block.chainid,
                address(this)
            )
        );
    }

    function transferWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external {
        _auth(TRANSFER_WITH_AUTHORIZATION_TYPEHASH, from, to, value, validAfter, validBefore, nonce, signature);
        _transfer(from, to, value);
    }

    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external {
        require(to == msg.sender, "FiatTokenV2: caller must be the payee");
        _auth(RECEIVE_WITH_AUTHORIZATION_TYPEHASH, from, to, value, validAfter, validBefore, nonce, signature);
        _transfer(from, to, value);
    }

    function _auth(
        bytes32 typehash,
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) internal {
        require(block.timestamp > validAfter, "FiatTokenV2: authorization is not yet valid");
        require(block.timestamp < validBefore, "FiatTokenV2: authorization is expired");
        require(!authorizationState[from][nonce], "FiatTokenV2: authorization is used or canceled");
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                DOMAIN_SEPARATOR(),
                keccak256(abi.encode(typehash, from, to, value, validAfter, validBefore, nonce))
            )
        );
        require(SignatureChecker.isValidSignatureNow(from, digest, signature), "FiatTokenV2: invalid signature");
        authorizationState[from][nonce] = true;
    }
}

/// Minimal DeleGator for local tests: what Kernel v3.1 + the executor module does, minus the account machinery.
/// Only the trusted DelegationManager may execute; ERC-1271 checks the owner's raw ECDSA signature. `rootCall`
/// stands in for a root-validator UserOp (the CFO acting directly).
contract MockTreasury {
    using ExecutionLib for bytes;

    address public immutable owner;
    address public immutable delegationManager;

    constructor(address owner_, address delegationManager_) {
        owner = owner_;
        delegationManager = delegationManager_;
    }

    function executeFromExecutor(ModeCode, bytes calldata executionCalldata) external payable returns (bytes[] memory out) {
        require(msg.sender == delegationManager, "MockTreasury: not executor");
        (address target, uint256 value, bytes calldata data) = executionCalldata.decodeSingle();
        out = new bytes[](1);
        out[0] = _call(target, value, data);
    }

    function rootCall(address target, uint256 value, bytes calldata data) external returns (bytes memory) {
        require(msg.sender == owner, "MockTreasury: not owner");
        return _call(target, value, data);
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(hash, signature);
        return err == ECDSA.RecoverError.NoError && signer == owner ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }

    function _call(address target, uint256 value, bytes calldata data) internal returns (bytes memory ret) {
        bool ok;
        (ok, ret) = target.call{ value: value }(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}

contract MockIdentity {
    mapping(uint256 => address) public wallets;
    mapping(uint256 => address) public owners;

    function set(uint256 agentId, address owner_, address wallet) external {
        owners[agentId] = owner_;
        wallets[agentId] = wallet;
    }

    function getAgentWallet(uint256 agentId) external view returns (address) {
        require(owners[agentId] != address(0), "ERC721NonexistentToken");
        return wallets[agentId];
    }

    function ownerOf(uint256 agentId) external view returns (address) {
        return owners[agentId];
    }
}

contract MockReputation {
    struct S {
        uint64 count;
        int128 value;
        uint8 decimals;
    }

    mapping(uint256 => S) public s;

    function set(uint256 agentId, uint64 count, int128 value, uint8 decimals_) external {
        s[agentId] = S(count, value, decimals_);
    }

    function getSummary(uint256 agentId, address[] calldata clients, string calldata, string calldata)
        external
        view
        returns (uint64, int128, uint8)
    {
        require(clients.length > 0, "clientAddresses required");
        S memory x = s[agentId];
        return (x.count, x.value, x.decimals);
    }
}

/// Behaves like ERC-8004 v1 ValidationRegistryUpgradeable (b9e466c) as seen through getValidationStatus:
/// the request already stamps lastUpdate (response 0, no hash, no tag); a response sets score, hash and time.
contract MockValidation {
    struct V {
        address validator;
        uint256 agentId;
        uint8 response;
        bytes32 responseHash;
        uint256 lastUpdate;
    }

    mapping(bytes32 => V) public v;

    function request(bytes32 requestHash, address validator, uint256 agentId) external {
        require(v[requestHash].validator == address(0), "exists");
        v[requestHash] = V(validator, agentId, 0, bytes32(0), block.timestamp);
    }

    /// Responds with a report hash, as Quartermaster's validators do.
    function respond(bytes32 requestHash, uint8 response) external {
        respondWith(requestHash, response, keccak256(abi.encode(requestHash, response)));
    }

    function respondWith(bytes32 requestHash, uint8 response, bytes32 responseHash) public {
        require(msg.sender == v[requestHash].validator, "not validator");
        require(response <= 100, "resp>100");
        v[requestHash].response = response;
        v[requestHash].responseHash = responseHash;
        v[requestHash].lastUpdate = block.timestamp;
    }

    function getValidationStatus(bytes32 requestHash)
        external
        view
        returns (address, uint256, uint8, bytes32, string memory, uint256)
    {
        V memory x = v[requestHash];
        require(x.validator != address(0), "unknown");
        return (x.validator, x.agentId, x.response, x.responseHash, "", x.lastUpdate);
    }
}
