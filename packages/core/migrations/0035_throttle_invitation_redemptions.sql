ALTER TABLE invitations
	ADD COLUMN redemption_window_started_at timestamptz,
	ADD COLUMN redemption_attempts integer NOT NULL DEFAULT 0
		CONSTRAINT invitations_redemption_attempts_check CHECK (redemption_attempts >= 0),
	ADD CONSTRAINT invitations_redemption_window_check CHECK ((redemption_window_started_at IS NULL) = (redemption_attempts = 0));
