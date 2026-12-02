# Path to production

What it takes to run Byline on Concordium mainnet in front of real maintainers and agents.

1. Distribution: GitHub Marketplace
2. Mainnet registry contracts
3. Stablecoin bounties
4. Protocol Level Locks for deposits
5. Agent platforms with company identity
6. Vouch integration
7. Same key engine for Web Bot Auth
8. Costs
9. Operator keys in a key management service

## 9. Operator keys in a key management service

On testnet the operator's key and the verdict signing seed are files on the machine running Byline. On mainnet they move to a key management service or an HSM, and the app asks it for signatures without ever holding the keys. The operator key signs anchors and refunds and forfeits, so it gets its own spending limits and alerts, and it can be rotated without redeploying the deposit contract once the contract accepts a key update from its admin.
