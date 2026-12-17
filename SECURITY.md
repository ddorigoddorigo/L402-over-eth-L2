# Security policy

## Reporting a vulnerability

Please do **not** open a public issue, pull request or discussion for a security problem.

Report it privately through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**.

A useful report includes:

- the affected file or component, and the commit you looked at;
- what an attacker can achieve, and what they need to do it;
- steps to reproduce, ideally a test that runs locally.

Only test against local networks or your own testnet deployments, never against someone else's channels or servers. Please give us time to release a fix before publishing the details. We are glad to credit you, unless you prefer to stay anonymous.

## Scope

In scope: everything under `packages/`, in particular

- `L402Escrow.sol`: loss, theft or freezing of funds, and ways to void vouchers already handed out;
- the gatekeeper: ways to get a paid call without a voucher the escrow will settle;
- the client: ways for a server to make an agent sign or deposit more than its policy allows.

The [known limits](docs/guidaeng.md#known-limits) are documented and are not vulnerabilities by themselves, but a new way to exploit one of them is worth reporting.

## Supported versions

The project has not been audited and is meant for testnets only. Fixes land on the default branch; there are no backports. The escrow is not upgradeable, so a fix to the contract requires deploying a new one.
