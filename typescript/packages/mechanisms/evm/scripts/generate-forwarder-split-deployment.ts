import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  concatHex,
  getAddress,
  getCreate2Address,
  keccak256,
  toFunctionSelector,
  toHex,
  zeroHash,
  type Hex,
} from "viem";
import { splitForwarderAbi } from "../src/split/abi";
import { SPLIT_FORWARDER_ADDRESS, SPLIT_FORWARDER_RUNTIME_CODE_HASH } from "../src/split/constants";

const factoryAddress = getAddress("0x4e59b44847b379578588920cA78FbF26c0B4956C");
const factoryRuntimeCode =
  "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3" as const;
const salt = zeroHash;

type FoundryArtifact = {
  bytecode: { object: Hex };
  deployedBytecode: { object: Hex };
  metadata: {
    compiler: { version: string };
    settings: {
      evmVersion: string;
      metadata: { bytecodeHash: string };
      optimizer: { enabled: boolean; runs: number };
      viaIR?: boolean;
    };
  };
};

/**
 * Counts the bytes a hex string encodes.
 *
 * @param value - A 0x-prefixed hex string
 * @returns The number of bytes
 */
function byteLength(value: Hex): number {
  return (value.length - 2) / 2;
}

/**
 * Fails when a checked-in file differs from what this build generates.
 *
 * @param path - The checked-in file
 * @param expected - The freshly generated content
 */
async function expectFile(path: string, expected: string): Promise<void> {
  const existing = await readFile(path, "utf8");
  if (existing !== expected) throw new Error(`${path} is stale; run make deployment`);
}

/**
 * Writes a generated file, creating its directory when needed.
 *
 * @param path - The file to write
 * @param value - The generated content
 */
async function writeGenerated(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value);
}

/**
 * Generates, or with `--check` verifies, the deployment manifest, initcode and calldata of the
 * split forwarder from the compiled contract artifact.
 */
async function main(): Promise<void> {
  const root = resolve(process.cwd(), "../../../../../..");
  const artifactRelative = "dist/foundry/ERC3009ForwarderSplit.sol/ERC3009ForwarderSplit.json";
  const artifactPath = resolve(root, artifactRelative);
  const outputDirectory = resolve(root, "deployments");
  const manifestPath = resolve(outputDirectory, "erc3009-forwarder-split.json");
  const initCodePath = resolve(outputDirectory, "erc3009-forwarder-split.initcode.hex");
  const calldataPath = resolve(outputDirectory, "erc3009-forwarder-split.calldata.hex");
  const check = process.argv.includes("--check");

  const artifact = JSON.parse(await readFile(artifactPath, "utf8")) as FoundryArtifact;
  const initCode = artifact.bytecode.object;
  const runtimeCode = artifact.deployedBytecode.object;
  const initCodeHash = keccak256(initCode);
  const runtimeCodeHash = keccak256(runtimeCode);
  const deploymentCalldata = concatHex([salt, initCode]);
  const address = getCreate2Address({
    from: factoryAddress,
    salt,
    bytecodeHash: initCodeHash,
  });

  // The SDK pins the reference forwarder address. It must be the address this build produces.
  if (getAddress(SPLIT_FORWARDER_ADDRESS) !== address) {
    throw new Error(
      `SPLIT_FORWARDER_ADDRESS in src/split/constants.ts is ${SPLIT_FORWARDER_ADDRESS}, but this build deploys to ${address}`,
    );
  }

  if (SPLIT_FORWARDER_RUNTIME_CODE_HASH !== runtimeCodeHash) {
    throw new Error(
      `SPLIT_FORWARDER_RUNTIME_CODE_HASH in src/split/constants.ts is ${SPLIT_FORWARDER_RUNTIME_CODE_HASH}, but this build's runtime hashes to ${runtimeCodeHash}`,
    );
  }

  // ERC-165 identifier of the forwarder interface: the XOR of the two `settle` selectors.
  const interfaceId = toHex(
    splitForwarderAbi
      .filter(item => item.type === "function" && item.name === "settle")
      .reduce((id, item) => id ^ BigInt(toFunctionSelector(item)), 0n),
    { size: 4 },
  );

  const manifest = {
    schemaVersion: 1,
    status: "provisional",
    specificationVersion: "1.0",
    contract: "ERC3009ForwarderSplit",
    interfaceId,
    compiler: {
      version: artifact.metadata.compiler.version,
      evmVersion: artifact.metadata.settings.evmVersion,
      optimizer: artifact.metadata.settings.optimizer,
      viaIR: artifact.metadata.settings.viaIR === true,
      bytecodeHash: artifact.metadata.settings.metadata.bytecodeHash,
      cborMetadata: false,
    },
    factory: {
      name: "Arachnid deterministic deployment proxy",
      address: factoryAddress,
      source: "https://github.com/Arachnid/deterministic-deployment-proxy",
      runtimeCodeHash: keccak256(factoryRuntimeCode),
    },
    salt,
    initCode: {
      artifact: artifactRelative,
      exactCopy: "deployments/erc3009-forwarder-split.initcode.hex",
      bytes: byteLength(initCode),
      keccak256: initCodeHash,
    },
    runtimeCode: {
      bytes: byteLength(runtimeCode),
      keccak256: runtimeCodeHash,
    },
    deployment: {
      status: "provisional-target",
      address,
      calldata: "deployments/erc3009-forwarder-split.calldata.hex",
      calldataFormat: "bytes32 salt || contract initCode",
      calldataBytes: byteLength(deploymentCalldata),
      calldataKeccak256: keccak256(deploymentCalldata),
    },
  };

  const renderedManifest = `${JSON.stringify(manifest, null, 2)}\n`;
  const renderedInitCode = `${initCode}\n`;
  const renderedCalldata = `${deploymentCalldata}\n`;

  if (check) {
    await Promise.all([
      expectFile(manifestPath, renderedManifest),
      expectFile(initCodePath, renderedInitCode),
      expectFile(calldataPath, renderedCalldata),
    ]);
  } else {
    await Promise.all([
      writeGenerated(manifestPath, renderedManifest),
      writeGenerated(initCodePath, renderedInitCode),
      writeGenerated(calldataPath, renderedCalldata),
    ]);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
