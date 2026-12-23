# Parcelas do carro

- `/`: página pública, só para acompanhar.
- `/admin`: pede a senha e permite marcar os pagamentos.

## Colocar no Railway

1. New Project > Deploy from GitHub repo > `parcelas-carro`.
2. Em Variables, criar `SENHA_ADMIN` (8 caracteres ou mais).
3. Criar um Volume ligado ao serviço, com o caminho `/dados`. É onde os pagamentos ficam guardados.
4. Em Settings > Networking, clicar em Generate Domain. Esse é o link da compradora.
