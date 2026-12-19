# EDC sales-material document URLs

Each document on an EDC listing can be downloaded from a single endpoint:

```
https://api-prod.edc.dk/prod/documentmanagerazure/api/documents/downloads/GetAsFileStream
    ?caseGuid=<caseGuid>
    &documentTypeId=<documentTypeId>
    &subscription-key=<key>
```

A plain `GET` returns the PDF (`Content-Type: application/pdf`). No form, cookies, or
headers beyond a normal browser `User-Agent` are needed.

## Parameters

### `caseGuid`
The listing's internal GUID. It is in the listing page's HTML, in the view-model's
`id` field, e.g.:

```
"id":"626d13bf-119e-47ab-8db3-f84c507154f3","caseId":2472875,"caseNumber":"27403047"
```

So for a given `caseNumber` (the number in the listing URL), fetch the listing page
and read `id` out of the `vm`/`caseId` object.

### `documentTypeId`
A fixed code per document type — the same GUID across all listings. Known values:

| documentType          | documentTypeId                         |
|-----------------------|----------------------------------------|
| CasePresentation      | `4df613ec-2105-4930-9c09-fedd903c4d39` |
| CaseSOP               | `a4b16da0-4f04-41c4-836b-6608ba70bfc0` |
| CaseConditionReport   | `db75c4f5-0201-4518-9b0a-18cf827d583b` |
| CaseElectricityCheck  | `23010695-ec78-4eb2-b7f1-649374cdc4fe` |
| CaseEnergyReport      | `13217ac7-61fa-4ccf-8bbd-32201209d0f0` |
| AppartmentInsuranceProductInfo | `dd7e7048-8d70-4609-a87e-2689e7cbf436` |

A listing only has the documents that exist for it; requesting a `documentTypeId` the
listing does not have returns `400` with `"Document ... not found on case ..."`.

### `subscription-key`
A single global key, the same for every listing and visitor:

```
aa117bfeb51e4c4193d251075f11f24c
```

## Example

Energy report for listing `28404162` (caseGuid `971c70d4-a899-45cf-844f-17897c48f419`):

```
https://api-prod.edc.dk/prod/documentmanagerazure/api/documents/downloads/GetAsFileStream?caseGuid=971c70d4-a899-45cf-844f-17897c48f419&documentTypeId=13217ac7-61fa-4ccf-8bbd-32201209d0f0&subscription-key=aa117bfeb51e4c4193d251075f11f24c
```
