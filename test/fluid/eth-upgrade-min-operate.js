const { runMinOperateSuite } = require("./min-operate-suite.js");

const Strategy = artifacts.require("FluidLendStrategyMainnet_ETH");

// Developed and tested at blockNumber 67797000

const weth = "0x4200000000000000000000000000000000000006";
const fluid = "0x61E030A56D33e8260FdD81f03B162A79Fe3449Cd";

runMinOperateSuite({
  name: "Base Mainnet Fluid Lend ETH - upgrade, Fluid minimum operate amount",
  strategyArtifact: Strategy,
  vault: "0x24736f73c5FB1960862295730CFC61517992C2e6",
  underlying: weth,
  // the farmers wrap their own ETH
  underlyingWhale: null,
  wrapEth: true,
  investOnDeposit: true,
  compoundOnWithdraw: true,
  // the live ETH implementation is an older one: it redeems the fee in the hard work and in the full
  // exit, and the fee is below the minimum at the pinned block
  liveHardWorkReverts: true,
  liveFullExitReverts: true,
  // the reward token is WETH itself and no reward tokens are configured
  rewardTokenIsUnderlying: true,
  // a real depositor of the vault at the pinned block, and a withdrawal worth less than the minimum
  smallHolder: "0x3d8f0c586ff01b75349a5757904d9ac46aae91a7",
  smallHolderShares: "500000000000",
  // every holder of the vault at the pinned block
  holders: [
    "0x31a36d3eab4a8e0d365eb72ee9079603af6c421c",
    "0x7872893e528fe2c0829e405960db5b742112aa97",
    "0x3d8f0c586ff01b75349a5757904d9ac46aae91a7",
    "0x589f3bf9ef075f7803a2df5cf842aea18e22593f",
    "0x0866d77de360a88dbd3f3d7f6085d1c029885c30",
  ],
  fluid: fluid,
  fluidWhale: "0x9111a0197D48d9064D279c19cFBEb6015909d3F4",
  fluidMin: "1000000000000",           // 1e12 wei
  dust: "500000000000",                // below the Fluid minimum
  farmerBalance: "5000000000000000000",
  depositAmount: "1000000000000000000", // 1 WETH
  tinyDeposit: "1000000",
  liquidation: [
    {"uniV3": [fluid, weth]},
  ],
  uniV3Fee: [
    [fluid, weth, 10000],
  ],
});
