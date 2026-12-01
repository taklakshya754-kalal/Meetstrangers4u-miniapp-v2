CREATE TABLE IF NOT EXISTS public.adsgram_reward_claims (
    claim_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS adsgram_reward_claims_user_created_idx
    ON public.adsgram_reward_claims (user_id, created_at DESC);

GRANT SELECT, INSERT ON public.adsgram_reward_claims TO m4_call_api;
