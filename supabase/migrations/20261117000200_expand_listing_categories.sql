begin;

alter table public.listings
  drop constraint listings_category_check,
  add constraint listings_category_check check (category in (
    'Electronics',
    'Books',
    'Stationery',
    'Clothes',
    'Sports Equipment',
    'Bicycles & Accessories',
    'Hostel & Home',
    'Furniture',
    'Kitchen & Appliances',
    'Lab & Engineering',
    'Art & Craft',
    'Musical Instruments',
    'Gaming',
    'Bags & Accessories',
    'Other'
  ));

commit;
