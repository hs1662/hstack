import anthropic
from anthropic import WorkloadIdentityCredentials
import os


def fetch_github_oidc_token() -> str:
    # Set by the "Fetch GitHub OIDC token" step in .github/workflows/anthropic-wif-test.yml.
    return os.environ["JWT"]

client = anthropic.Anthropic(
    credentials=WorkloadIdentityCredentials(
        identity_token_provider=fetch_github_oidc_token,
        federation_rule_id="fdrl_01SKjCs2McjsrVUE6bMBfgmK",
        organization_id="5fba44b1-e1da-4959-b684-881e57f1974e",
        service_account_id="svac_019p9isZdF1TrzTqSd23Paqg",
        workspace_id="wrkspc_011khp9xNSyeRJjXKS3sRazw",
    ),
)

message = client.messages.create(
    model="claude-sonnet-5-5",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello, Claude"}],
)
print(next(block.text for block in message.content if block.type == "text"))
