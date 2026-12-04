//SPDX-License-Identifier: Unlicense
pragma solidity 0.8.26;

import "./AerodromeV2VolatileStrategy.sol";

contract AerodromeV2VolatileStrategyMainnet_WETH_VVV is AerodromeV2VolatileStrategy {

  constructor() {}

  function initializeStrategy(
    address _storage,
    address _vault
  ) public initializer {
    address underlying = address(0xcFC7dC24e9D302976f0B1EFB90a4D9B22b54b2A5); // vAMMV2-WETH/VVV
    address gauge = address(0x0201fb8297B493c084d201721D816Fd414BbFcfa);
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
