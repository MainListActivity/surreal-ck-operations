-- 旧收件行保留原有 created_at。新申请在首次入库时记录独立的 UTC 时间。
DEFINE FIELD OVERWRITE created_at ON TABLE product_feedback READONLY;
DEFINE FIELD OVERWRITE first_received_at ON TABLE product_feedback TYPE option<datetime>
  READONLY;

-- 防止过期申请的重放重新入库。记录仅有由收件号再次散列得到的 ID。
DEFINE TABLE IF NOT EXISTS product_trial_replay SCHEMAFULL PERMISSIONS NONE;
