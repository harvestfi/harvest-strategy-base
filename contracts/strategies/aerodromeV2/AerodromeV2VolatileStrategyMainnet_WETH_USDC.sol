//SPDX-License-Identifier: Unlicense
pragma solidity 0.8.26;

import "./AerodromeV2VolatileStrategy.sol";

contract AerodromeV2VolatileStrategyMainnet_WETH_USDC is AerodromeV2VolatileStrategy {

  constructor() {}

  function initializeStrategy(
    address _storage,
    address _vault
  ) public initializer {
    address underlying = address(0x800EB395B577B234C5065c8E0cCb0F3A1401B2c2); // vAMMV2-WETH/USDC
    address gauge = address(0x1D12EF783D557393a2780CB39a9d288aDe8c13B6);
    address aero = address(0x3f5bF3EdAc59d650D8fDf9657a71F2f904A3a4Ee);
    AerodromeV2Strategy.initializeBaseStrategy(
      _storage,
      underlying,
      _vault,
      gauge,
      aero
    );
    address[] memory rewards = new address[](1);
    rewards[0] = aero;
    _setRewardTokens(rewards);
  }
}
