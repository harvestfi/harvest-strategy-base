const { runMinOperateSuite } = require("./min-operate-suite.js");

const Strategy = artifacts.require("FluidLendStrategyMainnet_USDC");

// Developed and tested at blockNumber 67797000

const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const weth = "0x4200000000000000000000000000000000000006";
const fluid = "0x61E030A56D33e8260FdD81f03B162A79Fe3449Cd";

runMinOperateSuite({
  name: "Base Mainnet Fluid Lend USDC - upgrade, Fluid minimum operate amount",
  strategyArtifact: Strategy,
  vault: "0xD9e38d724CC5ee983BC0Fd0Ce35C3eB20417b673",
  underlying: usdc,
  underlyingWhale: "0xDDC976cB693fDa9c7570eC68Df397623E48815e9",
  investOnDeposit: true,
  compoundOnWithdraw: true,
  // the live implementation's hard work goes through at the pinned block
  liveHardWorkReverts: false,
  liveFullExitReverts: false,
  // a real depositor of the vault at the pinned block, and a withdrawal worth less than the minimum
  smallHolder: "0x9219d179644b8ad567b499b7d1c76a00d7108d43",
  smallHolderShares: "5000",
  // every holder of the vault at the pinned block
  holders: [
    "0xd00e821c550ce92ebd4a70becb02657da7a5c562",
    "0xe8269b33e47761f552e1a3070119560d5fa8bbd6",
    "0x92322c696dca2b9cc1ca6ee302ea2e733afc7adb",
    "0xa708c4bb354c41b07e4dfbf870ca91ad044ee87d",
    "0xb5b0fef5deff29803bb10b09940ba71bc18e39f9",
    "0xe42455ed64d801e34635c0ae21ff675b88a6025f",
    "0x9219d179644b8ad567b499b7d1c76a00d7108d43",
    "0x0d877dc7c8fa3ad980dfdb18b48ec9f8768359c4",
  ],
  fluid: fluid,
  fluidWhale: "0x9111a0197D48d9064D279c19cFBEb6015909d3F4",
  fluidMin: "10000",            // 0.01 USDC
  dust: "5000",                 // below the Fluid minimum
  farmerBalance: "5000000000",
  depositAmount: "1000000000",  // 1,000 USDC
  tinyDeposit: "100",
  liquidation: [
    {"uniV3": [fluid, weth]},
    {"uniV3": [fluid, weth, usdc]},
  ],
  uniV3Fee: [
    [fluid, weth, 10000],
  ],
});
