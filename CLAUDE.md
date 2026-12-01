# tuttoitalia-app: istruzioni per le sessioni

## Costi: niente attivita' a pagamento (regola di Cirano, 30.11.2026)

Cirano paga solo l'abbonamento Claude Max (100 $ al mese). Ogni funzione o automatismo nuovo deve restare a costo zero.

- **API di Claude:** si usa solo il credito API mensile compreso nel piano Max (100 $). In Console c'e' un limite di spesa di 80 $ al mese e la ricarica automatica e' spenta: al limite l'API si ferma, non addebita. Prima di aggiungere chiamate all'API stima quanto costano al mese e dillo a Cirano. Usa Haiku 5.5 dove basta. Mai chiamate in cicli frequenti senza un tetto.
- **GitHub Actions:** i 2000 minuti gratuiti al mese valgono per tutti i repository privati insieme. Nei repository privati solo esecuzioni rare. Gli automatismi frequenti vanno nei repository pubblici (tuttoitalia-web, tuttoitalia-app), nel cron del gestionale o sulla VM Oracle gratuita.
- **Servizi esterni:** nessun servizio, piano o componente aggiuntivo a pagamento senza chiedere prima a Cirano.
- **Nel browser quando si puo':** elaborazioni come la conversione delle foto (/convertitore) girano nel browser, senza server ne' database.
- **Segreti:** mai chiavi, token o password scritti nei file del repository (tuttoitalia-web e tuttoitalia-app sono pubblici: la cronologia resta). Solo variabili d'ambiente Vercel di tipo Secret o secret di GitHub.
