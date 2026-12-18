# opencoda 📋->🌐

a resource to easily access data from a [Coda]() table in a JSON format via API for publicly available documents without needing to set up an API key.

## Use Guide

This service is being hosted on Cloudflare Workers, available at https://opencoda.spencerc99.workers.dev/

To use, simply append the doc ID followed by the grid (table) ID. "https://opencoda.spencerc99.workers.dev/<DOC_ID>/<GRID_ID>"

Make sure that the doc is publicly accessible for viewing purposes. Note that if you only want programmatic access to a specific table in a doc and don't want to make the entire doc public, you can always cross-doc the target table into a new doc that you expose for this purpose.

![](copy-grid-id.png)
_how to get the table ID from a table in Coda_

### Forms

Using a `POST` to "https://opencoda.spencerc99.workers.dev/<FORM_ID>" with the fields filled out as parameters allows you to submit to a form programmatically. Note that this doesn't work with complex columns like Images or Files which use the form interface to upload first.

### Advanced Use

By default, data will be returned from the Coda API using the following parameters:

```
{
    useColumnNames: true,
    valueFormat: "simpleWithArrays",
    sortBy: "natural",
}
```

This is generally the best for simple data (text, images, numbers, lists of these things). If you would like to retain rich object information or rich text information (formatting for example), then you can override any of these parameters by appending them to the URL as query parameters.

### Images

Coda no longer serves uploaded images from public `codahosted.io` links (or through `codaio.imgix.net`). Images now load from `coda.io/blobs/...` with a token that expires after about 15 minutes, so a link saved anywhere stops working soon after.

opencoda gives each image a stable link instead. Swap the host of an old link and keep the rest of the path:

```
https://codahosted.io/docs/<DOC_ID>/blobs/<BLOB_ID>/<HASH>
https://codaio.imgix.net/docs/<DOC_ID>/blobs/<BLOB_ID>/<HASH>?w=450
→ https://opencoda.spencerc99.workers.dev/blobs/docs/<DOC_ID>/blobs/<BLOB_ID>/<HASH>
```

Table responses already rewrite image links this way. The worker looks up a fresh token for the doc when it needs one and streams the image, and Cloudflare caches the result, so nothing is copied out of Coda. imgix-style `w`, `h`, `fit` and `q` options resize the image only when the worker runs on a custom domain with Cloudflare Image Transformations turned on.

## Self-hosting

You are welcome to fork this and self-host on Cloudflare Workers, which will also allow you to use your own Coda API token in order to access private docs and remove the need to make any table public.
