CREATE TABLE IF NOT EXISTS weekly_metrics (
  week TEXT NOT NULL,
  metric TEXT NOT NULL,
  total INTEGER NOT NULL,
  PRIMARY KEY (week, metric)
);

CREATE VIEW IF NOT EXISTS weekly_metrics_report AS
SELECT week, metric, total FROM weekly_metrics WHERE total >= 5;
