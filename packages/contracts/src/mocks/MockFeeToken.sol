// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test token with two behaviours real tokens have: once `feeOn` is set it burns 1%
///         of every transfer, so the recipient gets less than requested, and it refuses
///         transfers to blocked addresses. For tests only.
contract MockFeeToken is ERC20 {
    bool public feeOn;
    mapping(address => bool) public blocked;

    error Blocked();

    constructor() ERC20("Mock Fee Token", "FEE") {}

    function setFeeOn(bool value) external {
        feeOn = value;
    }

    function setBlocked(address account, bool value) external {
        blocked[account] = value;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (blocked[to]) revert Blocked();
        super._update(from, to, value);
        if (feeOn && from != address(0) && to != address(0)) super._update(to, address(0), value / 100);
    }
}
