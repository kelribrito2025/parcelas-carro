# Parcelas do carro

- `/`: página pública. A compradora acompanha as parcelas e a garantia e avisa os pagamentos: por Pix, com comprovante, ou em espécie, sem anexo.
- `/admin`: pede a senha. Marca pagamentos, confere comprovantes e marca a entrega do carro (início da garantia de 90 dias).

Os comprovantes ficam no volume e só abrem com a senha.

## Colocar no Railway

1. New Project > Deploy from GitHub repo > `parcelas-carro`.
2. Em Variables, criar `SENHA_ADMIN` (8 caracteres ou mais).
3. Criar um Volume ligado ao serviço, com o caminho `/dados`. É onde os pagamentos ficam guardados.
4. Em Settings > Networking, clicar em Generate Domain. Esse é o link da compradora.

## Corrigir um pagamento marcado por engano

Pagamento salvo não pode ser desfeito nem alterado pela página. Para corrigir, crie no Railway a variável
`LIBERAR_CORRECAO` com o valor `sim`, desfaça no `/admin`, salve e apague a variável.

## Adiantamento

Antecipar é quitar as últimas parcelas; as próximas continuam vencendo e são pagas em ordem, sem desconto.
Cada mês completo de antecedência dá R$ 30 (1,2%) de desconto na parcela. Não vale com parcela vencida em aberto.
O desconto é calculado no envio do comprovante e fica gravado na confirmação. O valor está em `descMes`, em `server.js`.

## Atraso

Multa de 2% (R$ 50, uma vez) mais juros de 1% ao mês (R$ 25), contados por dia, por parcela vencida.
Até 2 dias de atraso não há cobrança (`tolerancia`); do 3º em diante, a conta é desde o vencimento.
Os valores estão em `multa` e `jurosMes`, em `server.js`.

## Perda do desconto

Se uma parcela atrasar mais de 30 dias (`limite`), o desconto das parcelas antecipadas antes disso e que ainda não teriam vencido
volta para a dívida, em "Desconto perdido". Vale só para antecipações feitas com o aviso na tela.

## Começar do zero

Com `LIBERAR_CORRECAO` igual a `sim`, o `/admin` mostra o botão "Zerar tudo". Os dados antigos ficam no volume, em `antes-<data>`.

## Chave Pix

Preenchida em Ajustes, no `/admin`, e guardada no volume (não fica no código). Aparece para a compradora quando ela escolhe Pix.
