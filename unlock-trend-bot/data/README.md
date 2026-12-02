# Дані

`npm run download` кладе сюди архіви з data.binance.vision (усе, крім `unlocks.csv`, у `.gitignore`):

```
data/spot/klines/1d/<SYMBOL>/<SYMBOL>-1d-YYYY-MM.csv      денні свічки споту (B)
data/futures/klines/1d/<SYMBOL>/<SYMBOL>-1d-YYYY-MM.csv   денні свічки USDⓈ-M перпетуалів (A)
data/futures/fundingRate/<SYMBOL>.csv                     історія фандингу (A)
data/unlocks.csv                                          календар розблокувань (A)
```

Кожен zip перевіряється за `.CHECKSUM` (SHA-256). Файл із невідповідною сумою не зберігається.
Час у нових спот-файлах (з 2025) у мікросекундах — при читанні все приводиться до мс UTC.
Символи беруться з лістингу архіву, тому делістнуті монети (MATIC, FTT, LUNA…) теж потрапляють у тест.

## unlocks.csv — відкрите питання етапу 1

Джерело календаря ще не вибране (див. ТЗ):

1. **DefiLlama** (безкоштовно, https://defillama.com/unlocks) — спершу перевірити, чи є минулі події з
   точними датами. Якщо так — вивантажити й привести до формату нижче.
2. **Tokenomist Pro** ($69/міс., 1 рік історії) — звірити з ним, якщо DefiLlama виглядає перспективно.
3. Або зібрати події вручну.

Застереження: сьогоднішній календар міг бути виправлений пізніше, ніж його було видно в реальному часі,
тому бектест може бути кращим за реальність.

Формат:

```
token,symbol,time_utc,amount_usd,pct_circulating,category
Arbitrum,ARB,2025-03-16T13:00:00Z,92000000,2.1,investors
```

`category`: `team`, `investors`, `ecosystem` (синоніми: founders/advisors → team, seed/private sale → investors,
community/treasury/foundation → ecosystem). Рядки з `#` — коментарі.
Приклад у блоці вище ілюструє лише формат — цифри не перевірені.
