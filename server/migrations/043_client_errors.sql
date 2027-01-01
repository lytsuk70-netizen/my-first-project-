-- 01.01.2027 black screen on the phone: errors of the app on the phone are kept here, so the cause can be seen
CREATE TABLE IF NOT EXISTS client_errors (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  message TEXT NOT NULL,
  stack TEXT,
  where_ TEXT,
  ua TEXT
);
CREATE INDEX IF NOT EXISTS client_errors_user_at ON client_errors (user_id, at DESC);
