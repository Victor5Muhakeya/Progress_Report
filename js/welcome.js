const schoolHeroImage = document.querySelector("#schoolHeroImage");

const schoolHeroSlides = [
    {
        src: "asserts/images/eagles wallpaper.jpg",
        alt: "Eagles Rising High School campus"
    },
    {
        src: "asserts/images/teachers2.jpeg",
        alt: "Eagles Rising High School teachers standing together"
    },
    {
        src: "asserts/images/teachers.jpeg",
        alt: "Eagles Rising High School teachers gathered outside the school"
    },
    {
        src: "asserts/images/learners.jpeg",
        alt: "Eagles Rising High School learners and teachers gathered outside the school"
    }
];

let schoolHeroSlideIndex = 0;

function showNextSchoolHeroSlide() {
    if (!schoolHeroImage) return;

    const nextIndex = (schoolHeroSlideIndex + 1) % schoolHeroSlides.length;
    const nextSlide = schoolHeroSlides[nextIndex];
    const preloadImage = new Image();

    preloadImage.onload = () => {
        schoolHeroImage.classList.add("is-changing");
        window.setTimeout(() => {
            schoolHeroImage.src = nextSlide.src;
            schoolHeroImage.alt = nextSlide.alt;
            schoolHeroSlideIndex = nextIndex;
            schoolHeroImage.classList.remove("is-changing");
        }, 550);
    };

    preloadImage.src = nextSlide.src;
}

window.setInterval(showNextSchoolHeroSlide, 5000);
