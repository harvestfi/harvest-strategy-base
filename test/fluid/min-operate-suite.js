// Shared suite for the Fluid "minimum operate amount" upgrade tests.
//
// Since Fluid's Liquidity layer upgrade of 2026-12-07 (Base block 67446553) every supply or withdraw
// below a per-token minimum reverts with FluidLiquidityError(11024), OperateAmountTooSmall. The
// minimum is 1e4 for USDC and EURC and 1e12 wei for ETH at the block these tests are pinned to.
//
// Each live vault has its own thin test file that calls runMinOperateSuite with its addresses.
const Utils = require("../utilities/Utils.js");
const {
  impersonates,
  setupCoreProtocol,
  depositVault,
} = require("../utilities/hh-utils.js");

const addresses = require("../test-config.js");
const BigNumber = require("bignumber.js");
const IERC20 = artifacts.require("IERC20");
const IERC4626 = artifacts.require("contracts/base/interface/IERC4626.sol:IERC4626");
const Vault = artifacts.require("VaultV2");
const IController = artifacts.require("IController");

// eip1967.strategyStorage.pendingFee and eip1967.strategyStorage.storedSupplied
const PENDING_FEE_SLOT = "0x0af7af9f5ccfa82c3497f40c7c382677637aee27293a6243a22216b51481bd97";
const STORED_SUPPLIED_SLOT = "0x280539da846b4989609abdccfea039bd1453e4f710c670b29b9eeaca0730c1a2";
// the rewardTokens array (its length) sits after Initializable and the two 50-slot storage gaps
const REWARD_TOKENS_SLOT = 101;

// FluidLiquidityError(uint256) selector and the OperateAmountTooSmall code (11024 = 0x2b10)
const FLUID_LIQUIDITY_ERROR = "dcab82e2";
const OPERATE_AMOUNT_TOO_SMALL = "2b10";

const PROFIT_LOG = "ProfitLogInReward(address,uint256,uint256,uint256)";

async function expectRevert(promise, what, fragments) {
  let message = null;
  try {
    await promise;
  } catch (e) {
    message = e.message;
  }
  assert.notEqual(message, null, what + " was expected to revert but it went through");
  for (const fragment of fragments) {
    assert.equal(message.includes(fragment), true, what + " reverted for a different reason: " + message);
  }
}

async function expectOperateAmountTooSmall(promise, what) {
  await expectRevert(promise, what, [FLUID_LIQUIDITY_ERROR, OPERATE_AMOUNT_TOO_SMALL]);
}

// The logs that `emitter` wrote in `tx` for the event with the given signature.
function logsOf(tx, emitter, signature) {
  const topic = web3.utils.keccak256(signature);
  return tx.receipt.rawLogs.filter(
    log => log.address.toLowerCase() == emitter.toLowerCase() && log.topics[0] == topic
  );
}

// The n-th 32-byte word of a log's data, as a number.
function word(log, n) {
  return new BigNumber("0x" + log.data.slice(2 + 64 * n, 2 + 64 * (n + 1)));
}

function pad(address) {
  return "0x" + address.slice(2).toLowerCase().padStart(64, "0");
}

// The profits in `token` that the strategy reported in `tx` (ProfitLogInReward with a non-zero amount).
function profitsIn(tx, emitter, token) {
  return logsOf(tx, emitter, PROFIT_LOG).filter(log => log.topics[1] == pad(token) && word(log, 0).gt(0));
}

// The sum of `token` that went from `from` to `to` in `tx`.
function transferred(tx, token, from, to) {
  return logsOf(tx, token, "Transfer(address,address,uint256)")
    .filter(log => log.topics[1] == pad(from) && log.topics[2] == pad(to))
    .reduce((sum, log) => sum.plus(word(log, 0)), new BigNumber(0));
}

async function takeSnapshot() {
  return await hre.network.provider.send("evm_snapshot", []);
}

async function restoreSnapshot(id) {
  await hre.network.provider.send("evm_revert", [id]);
}

// The next transaction is mined one second after the latest block, however long the calls in between take.
// Keeps the interest that accrues between a read and the transaction it prepares the same on every run.
async function nextBlockRightAway() {
  const latest = await web3.eth.getBlock("latest");
  await hre.network.provider.send("evm_setNextBlockTimestamp", [Number(latest.timestamp) + 1]);
}

async function writeSlot(target, slot, value) {
  const hex = "0x" + new BigNumber(value).toString(16).padStart(64, "0");
  await hre.network.provider.send("hardhat_setStorageAt", [target, slot, hex]);
}

async function giveGas(account) {
  await hre.network.provider.send("hardhat_setBalance", [account, "0x8AC7230489E80000"]); // 10 ETH
}

function runMinOperateSuite(config) {
  describe(config.name, function() {
    let accounts;
    let underlying;
    let governance;
    let farmer1;
    let farmer2;
    let controller;
    let vault;
    let strategy;
    let stateBeforeUpgrade;

    const fluidMin = new BigNumber(config.fluidMin);
    const deposit = new BigNumber(config.depositAmount);

    async function bn(promise) {
      return new BigNumber(await promise);
    }

    // Puts the strategy in the state "the pending fee is `fee` and nothing else has accrued yet".
    async function setPendingFee(fee) {
      await writeSlot(strategy.address, STORED_SUPPLIED_SLOT, await bn(strategy.currentBalance()));
      await writeSlot(strategy.address, PENDING_FEE_SLOT, fee);
    }

    async function fund(account, amount) {
      if (config.wrapEth) {
        // WETH9 wraps whatever ETH it is sent
        await web3.eth.sendTransaction({ from: account, to: config.underlying, value: amount });
      } else {
        await underlying.transfer(account, amount, { from: config.underlyingWhale });
      }
    }

    // What the upgrade must leave alone.
    async function readState(target) {
      const rewardTokensLength = await web3.eth.getStorageAt(target.address, REWARD_TOKENS_SLOT);
      const rewardTokens = [];
      for (let i = 0; i < parseInt(rewardTokensLength, 16); i++) {
        rewardTokens.push(await target.rewardTokens(i));
      }
      return {
        fToken: await target.fToken(),
        underlying: await target.underlying(),
        vault: await target.vault(),
        rewardToken: await target.rewardToken(),
        sell: await target.sell(),
        pausedInvesting: await target.pausedInvesting(),
        pendingFee: await web3.eth.getStorageAt(target.address, PENDING_FEE_SLOT),
        storedSupplied: await web3.eth.getStorageAt(target.address, STORED_SUPPLIED_SLOT),
        rewardTokensLength,
        rewardTokens,
      };
    }

    // Moves what sits idle in the vault into the strategy, so that the next withdrawal has to come from Fluid.
    async function sweepVault() {
      if ((await bn(underlying.balanceOf(vault.address))).gt(0)) {
        await controller.doHardWork(vault.address, { from: governance });
      }
    }

    // The underlying the fee recipients have been sent so far.
    async function feesReceived() {
      return await bn(underlying.balanceOf(await controller.rewardForwarder()));
    }

    // Deposits and withdraws everything again. Returns how much the farmer lost on the way.
    async function roundTripLoss() {
      const farmerOldBalance = await bn(underlying.balanceOf(farmer1));
      await depositVault(farmer1, underlying, vault, deposit.toFixed());
      // vaults that do not invest on deposit only move the funds on a hard work
      await controller.doHardWork(vault.address, { from: governance });
      await vault.withdraw((await bn(vault.balanceOf(farmer1))).toFixed(), { from: farmer1 });
      return farmerOldBalance.minus(await bn(underlying.balanceOf(farmer1)));
    }

    // Withdraws all of `holder`'s shares and checks that the holder got its share of the vault.
    // `expectExact`: the holder gets exactly its share (no hard work on withdraw), otherwise its share plus
    // the interest of the hard work on withdraw; null: no upper limit (the last holder takes what is left).
    // Returns the transaction, the amount received and the share the holder had before.
    async function exitFully(holder, expectExact) {
      const shares = await bn(vault.balanceOf(holder));
      const expected = (await bn(vault.underlyingBalanceWithInvestment()))
        .times(shares)
        .idiv(await bn(vault.totalSupply()));
      const before = await bn(underlying.balanceOf(holder));
      const tx = await vault.withdraw(shares.toFixed(), { from: holder });
      const received = (await bn(underlying.balanceOf(holder))).minus(before);
      // never less than its share (up to the rounding of a Fluid withdrawal) ...
      Utils.assertBNGte(received.plus(2), expected);
      // ... and on a vault that hard works on withdraw, its share plus the interest of that hard work
      if (expectExact !== null) {
        const slack = expectExact ? new BigNumber(2) : expected.idiv(1000).plus(2);
        Utils.assertBNGte(expected.plus(slack), received);
      }
      return [tx, received, expected];
    }

    before(async function() {
      governance = addresses.Governance;
      accounts = await web3.eth.getAccounts();
      farmer1 = accounts[1];
      farmer2 = accounts[2];

      const toImpersonate = [governance, addresses.ULOwner, config.smallHolder];
      if (config.underlyingWhale) toImpersonate.push(config.underlyingWhale);
      if (config.fluidWhale) toImpersonate.push(config.fluidWhale);
      await impersonates(toImpersonate);
      for (const account of toImpersonate) {
        await giveGas(account);
      }

      underlying = await IERC20.at(config.underlying);
      vault = await Vault.at(config.vault);
      controller = await IController.at(addresses.Controller);
      strategy = await config.strategyArtifact.at(await vault.strategy());
      stateBeforeUpgrade = await readState(strategy);
    });

    describe("Live strategy, before the upgrade", function() {
      let snapshot;
      beforeEach(async function() {
        snapshot = await takeSnapshot();
      });
      afterEach(async function() {
        await restoreSnapshot(snapshot);
      });

      it("the vault flags are the ones this configuration expects", async function() {
        assert.equal(await vault.investOnDeposit(), config.investOnDeposit);
        if (config.compoundOnWithdraw) {
          assert.equal(await vault.compoundOnWithdraw(), true);
        }
      });

      if (config.liveHardWorkReverts) {
        it("hard work reverts with Fluid's OperateAmountTooSmall", async function() {
          // the deployed implementation redeems the fee in the hard work, and the fee is below the minimum
          await expectOperateAmountTooSmall(
            controller.doHardWork(vault.address, { from: governance }),
            "hard work"
          );
        });

        it("the deployed hard work pays the fee out once it reaches the minimum", async function() {
          await setPendingFee(fluidMin.times(10));
          const tx = await controller.doHardWork(vault.address, { from: governance });
          Utils.assertBNEq(await strategy.pendingFee(), 0);
          assert.equal(profitsIn(tx, strategy.address, config.underlying).length, 1);
        });
      } else {
        it("hard work goes through", async function() {
          await sweepVault();
          await controller.doHardWork(vault.address, { from: governance });
        });

        it("the deployed hard work neither books nor pays the fee", async function() {
          await sweepVault();
          // a fee well above the minimum is pending and interest has accrued since the last update
          await setPendingFee(fluidMin.times(100));
          const current = await bn(strategy.currentBalance());
          await writeSlot(strategy.address, STORED_SUPPLIED_SLOT, current.minus(fluidMin.times(10)));
          const tx = await controller.doHardWork(vault.address, { from: governance });
          Utils.assertBNEq(await strategy.pendingFee(), fluidMin.times(100));
          assert.equal(profitsIn(tx, strategy.address, config.underlying).length, 0);
        });

      }

      if (config.compoundOnWithdraw && config.liveHardWorkReverts) {
        it("a holder's withdrawal reverts as well, because the vault hard works on withdraw", async function() {
          await expectOperateAmountTooSmall(
            vault.withdraw((await bn(vault.balanceOf(config.smallHolder))).toFixed(), { from: config.smallHolder }),
            "holder withdrawal"
          );
        });
      }

      it("a holder's withdrawal that needs less than the minimum from Fluid reverts", async function() {
        await sweepVault();
        Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
        await expectOperateAmountTooSmall(
          vault.withdraw(config.smallHolderShares, { from: config.smallHolder }),
          "small withdrawal"
        );
      });

      it("a withdrawal that needs less than the minimum from Fluid reverts", async function() {
        const idle = await bn(underlying.balanceOf(strategy.address));
        await expectOperateAmountTooSmall(
          strategy.withdrawToVault(idle.plus(fluidMin.div(2)).toFixed(), { from: governance }),
          "dust withdrawal"
        );
      });

      if (config.investOnDeposit) {
        it("a deposit below the minimum reverts, because the vault invests on deposit", async function() {
          await fund(farmer1, config.dust);
          await underlying.approve(vault.address, config.dust, { from: farmer1 });
          await expectOperateAmountTooSmall(
            vault.deposit(config.dust, farmer1, { from: farmer1 }),
            "dust deposit"
          );
        });
      }

      it("a full exit is broken while a fee is pending", async function() {
        if (config.liveFullExitReverts) {
          // this older implementation pays the fee out during the exit, which Fluid rejects as well
          await expectOperateAmountTooSmall(vault.withdrawAll({ from: governance }), "full exit");
          return;
        }
        // the exit itself goes through here, but it leaves the vault unusable
        if ((await bn(strategy.pendingFee())).eq(0)) {
          await writeSlot(strategy.address, PENDING_FEE_SLOT, fluidMin.div(2));
        }
        await vault.withdrawAll({ from: governance });

        // everything went to the vault, the pending fee has nothing behind it anymore
        await expectRevert(vault.getPricePerFullShare(), "the share price", ["0x11"]);
      });
    });

    describe("Upgraded strategy", function() {
      before(async function() {
        [controller, vault, strategy] = await setupCoreProtocol({
          "existingVaultAddress": config.vault,
          "upgradeStrategy": true,
          "strategyArtifact": config.strategyArtifact,
          "strategyArtifactIsUpgradable": true,
          "underlying": underlying,
          "governance": governance,
          "ULOwner": addresses.ULOwner,
          "liquidation": config.liquidation,
          "uniV3Fee": config.uniV3Fee,
        });
        await fund(farmer1, config.farmerBalance);
        await fund(farmer2, config.tinyDeposit);
      });

      it("keeps the strategy's storage across the upgrade", async function() {
        assert.deepEqual(await readState(strategy), stateBeforeUpgrade);
        // and the upgrade cleared the scheduled one
        assert.equal(await strategy.nextImplementation(), "0x0000000000000000000000000000000000000000");
        Utils.assertBNEq(await strategy.nextImplementationTimestamp(), 0);
      });

      it("hard work goes through with a fee pending below and above the minimum, and leaves the fee alone", async function() {
        // this code books and pays no fee in a hard work (see _handleFee): the fee must just stay put
        for (const fee of [fluidMin.div(2), fluidMin.minus(1), fluidMin, fluidMin.times(100)]) {
          await setPendingFee(fee);
          const feesBefore = await feesReceived();
          const tx = await controller.doHardWork(vault.address, { from: governance });

          Utils.assertBNEq(await strategy.pendingFee(), fee);
          assert.equal(logsOf(tx, strategy.address, "FeeRedeemSkipped(uint256)").length, 0);
          assert.equal(profitsIn(tx, strategy.address, config.underlying).length, 0);
          Utils.assertBNEq(await feesReceived(), feesBefore);
        }
        // the first hard work also moved what sat idle in the vault into the strategy
        Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
      });

      it("an idle amount below the minimum does not block the hard work and stays accounted for", async function() {
        await setPendingFee(0);
        const idleBefore = await bn(underlying.balanceOf(strategy.address));
        const investedBefore = await bn(strategy.investedUnderlyingBalance());
        await fund(farmer1, config.dust);
        await underlying.transfer(strategy.address, config.dust, { from: farmer1 });

        const tx = await controller.doHardWork(vault.address, { from: governance });

        const idleAfter = await bn(underlying.balanceOf(strategy.address));
        const investedAfter = await bn(strategy.investedUnderlyingBalance());
        Utils.assertBNEq(idleAfter, idleBefore.plus(config.dust));
        Utils.assertBNGte(investedAfter, investedBefore.plus(config.dust));
        const skipped = logsOf(tx, strategy.address, "SupplySkipped(uint256)");
        assert.equal(skipped.length, 1);
        Utils.assertBNEq(word(skipped[0], 0), idleAfter);
        // the approval for the refused supply was taken back
        Utils.assertBNEq(await underlying.allowance(strategy.address, await strategy.fToken()), 0);
      });

      if (config.compoundOnWithdraw) {
        it("a holder's withdrawal goes through while an amount below the minimum waits in the strategy", async function() {
          const snapshot = await takeSnapshot();
          try {
            Utils.assertBNGte(await underlying.balanceOf(strategy.address), config.dust);
            const shares = new BigNumber(config.smallHolderShares);
            const expected = (await bn(vault.underlyingBalanceWithInvestment()))
              .times(shares)
              .idiv(await bn(vault.totalSupply()));
            const before = await bn(underlying.balanceOf(config.smallHolder));

            const tx = await vault.withdraw(shares.toFixed(), { from: config.smallHolder });

            // the hard work the vault runs first left the dust where it was
            assert.equal(logsOf(tx, strategy.address, "SupplySkipped(uint256)").length, 1);
            const received = (await bn(underlying.balanceOf(config.smallHolder))).minus(before);
            Utils.assertBNGte(received.plus(2), expected);
            Utils.assertBNGte(expected.plus(expected.idiv(1000)).plus(2), received);
          } finally {
            await restoreSnapshot(snapshot);
          }
        });
      }

      it("a withdrawal that needs less than the minimum from Fluid goes through", async function() {
        await setPendingFee(0);
        const idle = await bn(underlying.balanceOf(strategy.address));
        const amount = idle.plus(fluidMin.div(2));
        const vaultBefore = await bn(underlying.balanceOf(vault.address));
        const investedBefore = await bn(strategy.investedUnderlyingBalance());

        await strategy.withdrawToVault(amount.toFixed(), { from: governance });

        // the vault got exactly what it asked for
        Utils.assertBNEq(await underlying.balanceOf(vault.address), vaultBefore.plus(amount));
        // everything else went back into Fluid and is still accounted for, up to rounding
        Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
        const investedAfter = await bn(strategy.investedUnderlyingBalance());
        Utils.assertBNGte(investedAfter, investedBefore.minus(amount).minus(3));
        Utils.assertBNGte(investedBefore.minus(amount).plus(investedBefore.idiv(10000)), investedAfter);

        // put it back to work for the next tests
        await controller.doHardWork(vault.address, { from: governance });
      });

      it("a holder's withdrawal that needs less than the minimum from Fluid goes through", async function() {
        Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
        const shares = new BigNumber(config.smallHolderShares);
        const expected = (await bn(vault.underlyingBalanceWithInvestment()))
          .times(shares)
          .idiv(await bn(vault.totalSupply()));
        // the amount is below the minimum, and the strategy holds nothing idle to pay it from
        Utils.assertBNGt(fluidMin, expected);
        Utils.assertBNGt(expected, await underlying.balanceOf(strategy.address));
        const before = await bn(underlying.balanceOf(config.smallHolder));

        await vault.withdraw(shares.toFixed(), { from: config.smallHolder });

        const received = (await bn(underlying.balanceOf(config.smallHolder))).minus(before);
        Utils.assertBNGte(received, expected);
        Utils.assertBNGte(expected.plus(expected.idiv(1000)).plus(1), received);
      });

      it("that withdrawal leaves a pending fee backed, also when more is asked for than there is", async function() {
        const snapshot = await takeSnapshot();
        try {
          // with a pending fee, the vault still gets exactly what it asked for
          await setPendingFee(fluidMin.times(50));
          let idle = await bn(underlying.balanceOf(strategy.address));
          let amount = idle.plus(fluidMin.div(2));
          let vaultBefore = await bn(underlying.balanceOf(vault.address));
          await strategy.withdrawToVault(amount.toFixed(), { from: governance });
          Utils.assertBNEq(await underlying.balanceOf(vault.address), vaultBefore.plus(amount));
          Utils.assertBNGte(await strategy.investedUnderlyingBalance(), fluidMin);

          // asking for more than the whole position: the vault gets everything except the fee
          await setPendingFee(fluidMin.times(50));
          idle = await bn(underlying.balanceOf(strategy.address));
          const investedBefore = await bn(strategy.investedUnderlyingBalance());
          vaultBefore = await bn(underlying.balanceOf(vault.address));
          amount = idle.plus(await bn(strategy.currentBalance())).plus(1000);
          await strategy.withdrawToVault(amount.toFixed(), { from: governance });

          const received = (await bn(underlying.balanceOf(vault.address))).minus(vaultBefore);
          Utils.assertBNGte(received, investedBefore.minus(3));
          Utils.assertBNGte(investedBefore.plus(investedBefore.idiv(10000)), received);
          // what backs the fee stayed in the strategy, up to rounding
          const fee = await bn(strategy.pendingFee());
          Utils.assertBNGte(fee, fluidMin.times(50));
          const held = (await bn(underlying.balanceOf(strategy.address))).plus(await bn(strategy.currentBalance()));
          Utils.assertBNGte(held, fee.minus(3));
          Utils.assertBNGte(fluidMin, await strategy.investedUnderlyingBalance());
          // and the vault still prices its shares
          await vault.getPricePerFullShare();
        } finally {
          await restoreSnapshot(snapshot);
        }
      });

      // The strategy can be emptied by governance and by an emergency exit: its Fluid position is either
      // nothing or something Fluid lets out.
      async function expectPositionCanBeEmptied() {
        const position = await bn(strategy.currentBalance());
        assert.equal(position.eq(0) || position.gte(fluidMin), true, "Fluid position left below the minimum: " + position.toFixed());
        let snapshot = await takeSnapshot();
        try {
          await vault.withdrawAll({ from: governance });
          Utils.assertBNEq(await strategy.currentBalance(), 0);
        } finally {
          await restoreSnapshot(snapshot);
        }
        snapshot = await takeSnapshot();
        try {
          await strategy.emergencyExit({ from: governance });
          Utils.assertBNEq(await strategy.currentBalance(), 0);
        } finally {
          await restoreSnapshot(snapshot);
        }
      }

      it("a withdrawal that would leave less than minPosition() in Fluid takes everything out, and the rest waits in the strategy", async function() {
        const minPosition = await bn(strategy.minPosition());
        const fToken = await strategy.fToken();
        const minted = (tx) => transferred(tx, fToken, "0x0000000000000000000000000000000000000000", strategy.address);
        // what the withdrawal leaves: exactly Fluid's minimum, between it and minPosition(), above minPosition()
        for (const left of [fluidMin, fluidMin.times(3).idiv(2), fluidMin.times(3)]) {
          const snapshot = await takeSnapshot();
          try {
            await setPendingFee(0);
            const idle = await bn(underlying.balanceOf(strategy.address));
            const amount = idle.plus(await bn(strategy.currentBalance())).minus(left);
            const vaultBefore = await bn(underlying.balanceOf(vault.address));

            await nextBlockRightAway();
            const tx = await strategy.withdrawToVault(amount.toFixed(), { from: governance });

            // the vault got exactly what it asked for, and nothing went back into Fluid
            Utils.assertBNEq(await underlying.balanceOf(vault.address), vaultBefore.plus(amount));
            Utils.assertBNEq(minted(tx), 0);
            if (left.gte(minPosition)) {
              // a partial withdrawal: the rest never left Fluid
              Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
              Utils.assertBNGte(await strategy.currentBalance(), minPosition.minus(2));
              await expectPositionCanBeEmptied();
              continue;
            }
            // everything was taken out, the rest stays in the strategy and is still counted
            Utils.assertBNEq(await strategy.currentBalance(), 0);
            const waiting = await bn(underlying.balanceOf(strategy.address));
            // (what was asked to be left, plus the interest of the blocks in between)
            Utils.assertBNGte(waiting.plus(2), left);
            Utils.assertBNGt(minPosition, waiting);
            Utils.assertBNEq(await strategy.investedUnderlyingBalance(), waiting.minus(await bn(strategy.pendingFee())));
            await expectPositionCanBeEmptied();

            // a hard work leaves it there: supplied on its own it would make a position Fluid does not let out
            let hardWork = await strategy.doHardWork({ from: governance });
            Utils.assertBNEq(minted(hardWork), 0);
            assert.equal(logsOf(hardWork, strategy.address, "SupplySkipped(uint256)").length, 0);
            Utils.assertBNEq(await underlying.balanceOf(strategy.address), waiting);
            await expectPositionCanBeEmptied();

            // once enough has come in, all of it is supplied
            const more = minPosition.minus(waiting);
            await fund(farmer1, more.toFixed());
            await underlying.transfer(strategy.address, more.toFixed(), { from: farmer1 });
            hardWork = await strategy.doHardWork({ from: governance });
            Utils.assertBNGt(minted(hardWork), 0);
            Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
            Utils.assertBNGte(await strategy.currentBalance(), fluidMin);
            await expectPositionCanBeEmptied();
          } finally {
            await restoreSnapshot(snapshot);
          }
        }
      });

      it("while investing is paused, a withdrawal that takes everything out of Fluid keeps the rest in the strategy", async function() {
        const snapshot = await takeSnapshot();
        try {
          await strategy.emergencyExit({ from: governance });
          // Fluid shares the strategy holds while paused (here supplied on its behalf)
          const fToken = await IERC4626.at(await strategy.fToken());
          const shares = fluidMin.times(5);
          await fund(farmer1, shares.toFixed());
          await underlying.approve(fToken.address, shares.toFixed(), { from: farmer1 });
          await fToken.deposit(shares.toFixed(), strategy.address, { from: farmer1 });
          await setPendingFee(0);
          const idle = await bn(underlying.balanceOf(strategy.address));
          // leaves less than minPosition() in Fluid, so everything is taken out
          const amount = idle.plus(await bn(strategy.currentBalance())).minus(fluidMin);
          const vaultBefore = await bn(underlying.balanceOf(vault.address));

          await strategy.withdrawToVault(amount.toFixed(), { from: governance });

          // the vault got exactly what it asked for, the rest stays in the strategy and is counted
          Utils.assertBNEq(await underlying.balanceOf(vault.address), vaultBefore.plus(amount));
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          Utils.assertBNGte(await underlying.balanceOf(strategy.address), fluidMin);
          Utils.assertBNGte(await strategy.investedUnderlyingBalance(), fluidMin);
          assert.equal(await strategy.pausedInvesting(), true);
        } finally {
          await restoreSnapshot(snapshot);
        }
      });

      it("a deposit is never charged as profit", async function() {
        const priceBefore = await bn(vault.getPricePerFullShare());
        const feesBefore = await feesReceived();

        await underlying.approve(vault.address, deposit.toFixed(), { from: farmer1 });
        const tx1 = await vault.deposit(deposit.toFixed(), farmer1, { from: farmer1 });
        // vaults that do not invest on deposit only move the funds on a hard work
        const tx2 = await controller.doHardWork(vault.address, { from: governance });

        for (const tx of [tx1, tx2]) {
          assert.equal(profitsIn(tx, strategy.address, config.underlying).length, 0);
        }
        Utils.assertBNEq(await feesReceived(), feesBefore);
        Utils.assertBNGte(await vault.getPricePerFullShare(), priceBefore);
        // the deposit went to Fluid
        Utils.assertBNGt(new BigNumber(config.dust), await underlying.balanceOf(strategy.address));

        await vault.withdraw((await bn(vault.balanceOf(farmer1))).toFixed(), { from: farmer1 });
        Utils.assertBNGte(await vault.getPricePerFullShare(), priceBefore);
      });

      if (config.rewardTokenIsUnderlying) {
        it("with a reward token to sell, only what the sale brings in is charged as profit, not the deposit", async function() {
          const snapshot = await takeSnapshot();
          try {
            await strategy.addRewardToken(config.fluid, { from: governance });
            const fluidToken = await IERC20.at(config.fluid);
            await fluidToken.transfer(strategy.address, new BigNumber(10e18).toFixed(), { from: config.fluidWhale });
            const priceBefore = await bn(vault.getPricePerFullShare());

            await underlying.approve(vault.address, deposit.toFixed(), { from: farmer1 });
            const tx = await vault.deposit(deposit.toFixed(), farmer1, { from: farmer1 });

            // the vault invested the deposit and the hard work sold the reward token in the same transaction
            Utils.assertBNEq(transferred(tx, underlying.address, vault.address, strategy.address), deposit);
            const proceeds = logsOf(tx, underlying.address, "Transfer(address,address,uint256)")
              .filter(log => log.topics[2] == pad(strategy.address) && log.topics[1] != pad(vault.address))
              .reduce((sum, log) => sum.plus(word(log, 0)), new BigNumber(0));
            Utils.assertBNGt(proceeds, 1e8);
            const notified = profitsIn(tx, strategy.address, config.underlying);
            assert.equal(notified.length, 1);
            Utils.assertBNEq(word(notified[0], 0), proceeds);
            Utils.assertBNGte(await vault.getPricePerFullShare(), priceBefore);
          } finally {
            await restoreSnapshot(snapshot);
          }
        });
      }

      it("deposits and withdrawals work while the fee sits below the minimum", async function() {
        const fee = fluidMin.div(2);
        await setPendingFee(fee);
        const lost = await roundTripLoss();
        console.log("farmer balance change over deposit + withdraw:", lost.negated().toFixed());
        // the farmer gets the deposit back, up to rounding
        Utils.assertBNGt(deposit.div(100000), lost);
        // the fee stayed pending all the way through
        const pending = await bn(strategy.pendingFee());
        Utils.assertBNGte(pending, fee);
        Utils.assertBNGt(fee.plus(fluidMin), pending);
      });

      it("a full exit while a fee is pending keeps the fee backed, and the vault carries on afterwards", async function() {
        await setPendingFee(fluidMin.times(3));
        const fee = await bn(strategy.pendingFee());
        const priceBefore = await bn(vault.getPricePerFullShare());

        await vault.withdrawAll({ from: governance });

        // the strategy holds back exactly the fee it still owes, the rest is in the vault
        Utils.assertBNEq(await strategy.pendingFee(), fee);
        Utils.assertBNEq(await underlying.balanceOf(strategy.address), fee);
        Utils.assertBNEq(await strategy.currentBalance(), 0);
        Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
        Utils.assertBNGte(await vault.getPricePerFullShare(), priceBefore);

        // the next hard work puts everything back to work; the fee stays owed and stays backed
        const tx = await controller.doHardWork(vault.address, { from: governance });
        assert.equal(profitsIn(tx, strategy.address, config.underlying).length, 0);
        Utils.assertBNEq(await underlying.balanceOf(strategy.address), 0);
        Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
        Utils.assertBNEq(await strategy.pendingFee(), fee);
        const current = await bn(strategy.currentBalance());
        Utils.assertBNGt(current, fee);
        Utils.assertBNEq(await strategy.investedUnderlyingBalance(), current.minus(fee));
        Utils.assertBNGte(await vault.getPricePerFullShare(), priceBefore);

        const lost = await roundTripLoss();
        console.log("farmer balance change over deposit + withdraw after the full exit:", lost.negated().toFixed());
        Utils.assertBNGt(deposit.div(100000), lost);
      });

      it("a fee larger than what the strategy holds does not break the vault", async function() {
        const snapshot = await takeSnapshot();
        try {
          await setPendingFee(fluidMin.div(2));
          await vault.withdrawAll({ from: governance });
          const held = await bn(underlying.balanceOf(strategy.address));
          const inVault = await bn(underlying.balanceOf(vault.address));

          // one unit more is owed than the strategy has: a plain subtraction would revert here
          await writeSlot(strategy.address, PENDING_FEE_SLOT, held.plus(1));
          Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);
          await vault.getPricePerFullShare();

          // another full exit goes through and has nothing to hand over
          await vault.withdrawAll({ from: governance });
          Utils.assertBNEq(await underlying.balanceOf(strategy.address), held);
          Utils.assertBNEq(await underlying.balanceOf(vault.address), inVault);
        } finally {
          await restoreSnapshot(snapshot);
        }
      });

      it("hard works, deposits and withdrawals keep going through over a day and the share price does not decrease", async function() {
        await setPendingFee(fluidMin.div(2));
        await underlying.approve(vault.address, new BigNumber(config.farmerBalance).toFixed(), { from: farmer1 });
        let sawSupplySkipped = false;
        const steps = 12;
        for (let i = 0; i < steps; i++) {
          if (config.fluidWhale && !config.rewardTokenIsUnderlying && i % 4 == 0) {
            const fluidToken = await IERC20.at(config.fluid);
            await fluidToken.transfer(strategy.address, new BigNumber(10e18).toFixed(), { from: config.fluidWhale });
          }
          if (i == 5) {
            // an amount below the minimum joins the idle balance in the middle of it
            await underlying.transfer(strategy.address, config.dust, { from: farmer1 });
          }

          let price = await bn(vault.getPricePerFullShare());
          let action = "none";
          if (i % 3 == 0) {
            action = "deposit";
            await vault.deposit(deposit.div(4).toFixed(), farmer1, { from: farmer1 });
          } else if (i % 3 == 1) {
            action = "withdraw";
            await vault.withdraw((await bn(vault.balanceOf(farmer1))).idiv(3).toFixed(), { from: farmer1 });
          }
          let newPrice = await bn(vault.getPricePerFullShare());
          Utils.assertBNGte(newPrice, price);

          price = newPrice;
          const tx = await controller.doHardWork(vault.address, { from: governance });
          if (logsOf(tx, strategy.address, "SupplySkipped(uint256)").length > 0) sawSupplySkipped = true;
          newPrice = await bn(vault.getPricePerFullShare());
          console.log(
            "step", i, action,
            "share price", price.toFixed(), "->", newPrice.toFixed(),
            "pending fee", (await bn(strategy.pendingFee())).toFixed()
          );
          Utils.assertBNGte(newPrice, price);

          await Utils.waitHours(2);
        }
        assert.equal(sawSupplySkipped, true, "the dust never had to wait");
      });

      // Every holder of the vault leaves, then a large and a tiny holder come in and leave again, with `feeSet`
      // pending in between.
      async function everyHolderLeaves(feeSet) {
        // the wrapper keeps the margin it documents: twice Fluid's minimum
        Utils.assertBNEq(await strategy.minPosition(), fluidMin.times(2));

        // all current holders of the vault, as of the pinned block
        let total = new BigNumber(0);
        for (const holder of config.holders) {
          total = total.plus(await bn(vault.balanceOf(holder)));
        }
        const farmerShares = await bn(vault.balanceOf(farmer1));
        Utils.assertBNEq(total.plus(farmerShares), await vault.totalSupply());

        await impersonates(config.holders);
        for (const holder of config.holders) {
          await giveGas(holder);
          if ((await bn(vault.balanceOf(holder))).gt(0)) {
            await exitFully(holder, !config.compoundOnWithdraw);
          }
        }

        // a large holder and a tiny one are left
        await underlying.approve(vault.address, deposit.toFixed(), { from: farmer1 });
        await vault.deposit(deposit.toFixed(), farmer1, { from: farmer1 });
        await underlying.approve(vault.address, config.tinyDeposit, { from: farmer2 });
        await vault.deposit(config.tinyDeposit, farmer2, { from: farmer2 });
        await controller.doHardWork(vault.address, { from: governance });
        await setPendingFee(feeSet);
        // interest accrues that no hard work has booked yet
        await Utils.waitHours(24);

        // the large holder leaves: the vault asks the strategy for almost everything
        let askedFromStrategy = null;
        if (!config.compoundOnWithdraw) {
          // without a hard work in between, the vault asks the strategy for exactly this much
          askedFromStrategy = (await bn(vault.underlyingBalanceWithInvestment()))
            .times(await bn(vault.balanceOf(farmer1)))
            .idiv(await bn(vault.totalSupply()))
            .minus(await bn(vault.underlyingBalanceInVault()));
        }
        const [tx] = await exitFully(farmer1, !config.compoundOnWithdraw);
        if (askedFromStrategy) {
          // and the strategy hands over all of it: its own limit never cuts into what the vault asks for
          Utils.assertBNGt(askedFromStrategy, 0);
          Utils.assertBNEq(transferred(tx, underlying.address, strategy.address, vault.address), askedFromStrategy);
        }

        // what stays in Fluid can still be taken out: nothing, or at least Fluid's minimum
        const position = await bn(strategy.currentBalance());
        assert.equal(position.eq(0) || position.gte(fluidMin), true, "Fluid position left below the minimum: " + position.toFixed());
        // so the strategy can still be emptied by governance and by an emergency exit
        let snapshot = await takeSnapshot();
        try {
          await vault.withdrawAll({ from: governance });
          Utils.assertBNEq(await strategy.currentBalance(), 0);
        } finally {
          await restoreSnapshot(snapshot);
        }
        snapshot = await takeSnapshot();
        try {
          await strategy.emergencyExit({ from: governance });
          Utils.assertBNEq(await strategy.currentBalance(), 0);
          assert.equal(await strategy.pausedInvesting(), true);
          await strategy.continueInvesting({ from: governance });
          assert.equal(await strategy.pausedInvesting(), false);
        } finally {
          await restoreSnapshot(snapshot);
        }

        // the last holder leaves
        const lastShares = await bn(vault.balanceOf(farmer2));
        Utils.assertBNEq(lastShares, await vault.totalSupply());
        // (it also gets the interest that the vault had not counted yet when the others left)
        const [, received] = await exitFully(farmer2, null);
        Utils.assertBNGte(received.plus(2), config.tinyDeposit);

        // nothing is left in the vault, the strategy keeps only what backs the fee
        Utils.assertBNEq(await vault.totalSupply(), 0);
        Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
        const fee = await bn(strategy.pendingFee());
        Utils.assertBNGte(fee, feeSet);
        Utils.assertBNEq(await strategy.currentBalance(), 0);
        Utils.assertBNEq(await underlying.balanceOf(strategy.address), fee);
        Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);

        // making sure the strategy can still be emptied for a next switch
        await strategy.withdrawAllToVault({ from: governance });
        Utils.assertBNEq(await strategy.investedUnderlyingBalance(), 0);

        if (feeSet.eq(0)) {
          await firstDepositOfTheMinimum();
        }
      }

      // The vault is empty. A deposit of exactly Fluid's minimum would make a position just below the minimum
      // if it were supplied on its own (Fluid rounds down), and that position could not be taken out anymore.
      async function firstDepositOfTheMinimum() {
        Utils.assertBNEq(await vault.totalSupply(), 0);
        Utils.assertBNEq(await strategy.currentBalance(), 0);
        const idle = await bn(underlying.balanceOf(strategy.address));
        Utils.assertBNGt(fluidMin, idle);

        await depositVault(farmer1, underlying, vault, fluidMin.toFixed());
        await controller.doHardWork(vault.address, { from: governance });

        // it waits in the strategy, and all of it is counted
        Utils.assertBNEq(await underlying.balanceOf(vault.address), 0);
        Utils.assertBNEq(await strategy.currentBalance(), 0);
        Utils.assertBNEq(await underlying.balanceOf(strategy.address), idle.plus(fluidMin));
        Utils.assertBNEq(await strategy.investedUnderlyingBalance(), idle.plus(fluidMin).minus(await bn(strategy.pendingFee())));

        // and the depositor gets all of it back
        const before = await bn(underlying.balanceOf(farmer1));
        await vault.withdraw((await bn(vault.balanceOf(farmer1))).toFixed(), { from: farmer1 });
        Utils.assertBNEq((await bn(underlying.balanceOf(farmer1))).minus(before), fluidMin);
        Utils.assertBNEq(await vault.totalSupply(), 0);
      }

      it("every holder can leave, and the last holder gets everything out, with no fee pending", async function() {
        // the live state of the vaults that hard work on withdraw: their fee stays at 0
        const snapshot = await takeSnapshot();
        try {
          await everyHolderLeaves(new BigNumber(0));
        } finally {
          await restoreSnapshot(snapshot);
        }
      });

      it("every holder can leave, and the last holder gets everything out, with a fee pending", async function() {
        await everyHolderLeaves(fluidMin.times(3));
      });
    });
  });
}

module.exports = {
  runMinOperateSuite,
};
