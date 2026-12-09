const { runMinOperateSuite } = require("./min-operate-suite.js");

const Strategy = artifacts.require("FluidLendStrategyMainnet_EURC");

// Developed and tested at blockNumber 67797000

const eurc = "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42";
const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const weth = "0x4200000000000000000000000000000000000006";
const fluid = "0x61E030A56D33e8260FdD81f03B162A79Fe3449Cd";

runMinOperateSuite({
  name: "Base Mainnet Fluid Lend EURC - upgrade, Fluid minimum operate amount",
  strategyArtifact: Strategy,
  vault: "0x96716C274F66C8A17a8574825904D19C5804e54b",
  underlying: eurc,
  underlyingWhale: "0x8e598D2b619100c7eb9051aB274773490c129edb",
  // this vault does not invest on deposit and has no compoundOnWithdraw flag: nothing hard works on
  // withdraw, so a withdrawal meets interest that has no fee booked yet
  investOnDeposit: false,
  compoundOnWithdraw: false,
  liveHardWorkReverts: false,
  liveFullExitReverts: false,
  // a real depositor of the vault at the pinned block, and a withdrawal worth less than the minimum
  smallHolder: "0x5141be68f4c11a5ecdda13e81391cbb70cf85a86",
  smallHolderShares: "3000",
  // every holder of the vault at the pinned block
  holders: [
    "0x5141be68f4c11a5ecdda13e81391cbb70cf85a86",
    "0x8d43d667c2e5c261f7dc0d9417842e1bf569fc29",
    "0x890dc8079b5a17ea2216d03ab59f9c23bfed91a3",
    "0x6355ef468f4cca82207463be3f421628a7029802",
    "0x180493090667a35d8511be743835dad8715d33be",
  ],
  fluid: fluid,
  fluidWhale: "0x9111a0197D48d9064D279c19cFBEb6015909d3F4",
  fluidMin: "10000",           // 0.01 EURC
  dust: "5000",                // below the Fluid minimum
  farmerBalance: "1000000000",
  depositAmount: "200000000",  // 200 EURC
  tinyDeposit: "100",
  liquidation: [
    {"uniV3": [fluid, weth]},
    {"uniV3": [fluid, weth, usdc, eurc]},
  ],
  uniV3Fee: [
    [fluid, weth, 10000],
  ],
});
