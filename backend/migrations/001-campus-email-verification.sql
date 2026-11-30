CREATE TABLE IF NOT EXISTS email_verification_codes (
    email varchar(254) PRIMARY KEY,
    code_hash char(64) NOT NULL,
    expires_at timestamptz NOT NULL,
    resend_after timestamptz NOT NULL,
    attempts_remaining integer NOT NULL CHECK (attempts_remaining BETWEEN 0 AND 5)
);
