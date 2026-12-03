-- Pedido só vai à Laquila depois da aprovação do lojista (LAQUILA_AUTO_SEND=false).
alter table orders add column if not exists laquila_approved_at timestamptz;
-- Para desfazer:
--   alter table orders drop column laquila_approved_at;
